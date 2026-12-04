import "server-only";
import type Stripe from "stripe";
import { query } from "../db";
import { formatDateTime } from "../format";
import { quote } from "../pricing";
import { createPermitToken, verifyPermitToken } from "../token";
import type { GuestPermit, Order, ParkingMode, Permit, Quote, Refund, RegistrationInput, Settings, SettlementOutcome } from "../types";
import { extensionSchema, registrationSchema } from "../validation";
import { AppError } from "./errors";
import { runNotificationJob } from "./notifications";
import { getSettings } from "./settings";
import { getStripe } from "./stripe";

type Reservation = { orderId: string; replacedSessionIds: string[] };
const expectedReservationErrors: Record<string, string> = {
  capacity_full: "Parking is full. Please contact the front desk.",
  not_found: "Parking permit not found.",
  not_extendable: "This parking permit can no longer be extended.",
  stale_quote: "Your parking expiry changed. Refresh and try again.",
};

function siteOrigin(): string {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL is required.");
  if (!URL.canParse(site)) throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL must be an HTTP(S) URL.");
  const url = new URL(site);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL must be an HTTP(S) URL.");
  }
  return url.origin;
}

function checkoutQuote(settings: Settings, mode: ParkingMode, quantity: number, start: Date | string): Quote {
  let priced: Quote;
  try {
    priced = quote(settings, mode, quantity, start);
  } catch (error) {
    if (error instanceof RangeError) throw new AppError("invalid_quote", error.message);
    throw error;
  }
  if (priced.amountCents < 50 || priced.amountCents > 99_999_999) {
    throw new AppError("invalid_quote", "This price is outside the supported range for card payments.");
  }
  return priced;
}

function deadlines() {
  const expiresAt = Math.ceil(Date.now() / 1000) + 31 * 60;
  return { expiresAt, holdUntil: new Date((expiresAt + 5 * 60) * 1000).toISOString() };
}

async function reserve<T extends Reservation>(sql: string, params: unknown[]): Promise<T> {
  try {
    const [reservation] = await query<T>(sql, params);
    return reservation;
  } catch (error) {
    if (error instanceof Error && Object.hasOwn(expectedReservationErrors, error.message)) {
      throw new AppError(error.message, expectedReservationErrors[error.message]);
    }
    throw error;
  }
}

async function openCheckout(
  stripe: Stripe, origin: string, reservation: Reservation, permit: Pick<Permit, "id" | "email">,
  settings: Settings, priced: Quote, expiresAt: number,
): Promise<{ url: string }> {
  const { orderId, replacedSessionIds } = reservation;
  let session: Stripe.Checkout.Session | undefined;
  try {
    await Promise.all(replacedSessionIds.map((id) =>
      stripe.checkout.sessions.expire(id).catch((error) => console.error("Could not expire replaced Stripe Checkout", error)),
    ));
    const returnUrl = origin + "/p/" + createPermitToken(permit.id);
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      adaptive_pricing: { enabled: false },
      customer_email: permit.email,
      client_reference_id: orderId,
      metadata: { order_id: orderId },
      expires_at: expiresAt,
      success_url: returnUrl + "?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: returnUrl + "?checkout=cancelled",
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: priced.amountCents,
          product_data: {
            name: settings.propertyName + " parking",
            description: "Valid until " + formatDateTime(priced.endsAt, settings.timezone),
          },
        },
      }],
    }, { idempotencyKey: "checkout:" + orderId });
    if (!session.url) throw new Error("Stripe did not return a Checkout URL.");

    const saved = await query<{ id: string }>(`
      UPDATE orders SET stripe_session_id=$2
      WHERE id=$1 AND status='pending' AND hold_expires_at>now() RETURNING id
    `, [orderId, session.id]);
    if (!saved.length) throw new AppError("checkout_replaced", "This checkout is no longer available. Please try again.");
    return { url: session.url };
  } catch (error) {
    if (session) {
      await stripe.checkout.sessions.expire(session.id)
        .catch((failure) => console.error("Could not expire unused Stripe Checkout", failure));
    }
    await query("SELECT void_order($1)", [orderId]);
    throw error;
  }
}

export async function startCheckout(registrationInput: RegistrationInput): Promise<{ url: string }> {
  const parsed = registrationSchema.safeParse(registrationInput);
  if (!parsed.success) throw new AppError("invalid_registration", parsed.error.issues[0].message);
  const { room, plate, make, color, email, mode, quantity } = parsed.data;
  const settings = await getSettings();
  const priced = checkoutQuote(settings, mode, quantity, new Date());
  const stripe = getStripe();
  const origin = siteOrigin();
  const { expiresAt, holdUntil } = deadlines();
  const reservation = await reserve<Reservation & { permitId: string }>(
    "SELECT * FROM reserve_permit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
    [room, plate, make ?? "", color ?? "", email, mode, quantity, priced.unitRateCents,
      priced.amountCents, priced.startsAt, priced.endsAt, holdUntil],
  );
  return openCheckout(stripe, origin, reservation, { id: reservation.permitId, email }, settings, priced, expiresAt);
}

async function findPermit(token: string): Promise<Permit | null> {
  const id = verifyPermitToken(token);
  if (!id) return null;
  const [permit] = await query<Permit>("SELECT * FROM permits WHERE id=$1", [id]);
  return permit ?? null;
}

export async function getPermitByToken(token: string): Promise<GuestPermit | null> {
  const permit = await findPermit(token);
  if (!permit) return null;
  const orders = await query<Order>("SELECT * FROM orders WHERE permit_id=$1 ORDER BY created_at DESC, id", [permit.id]);
  return { ...permit, orders };
}

export async function startExtension(token: string, quantity: number, mode: ParkingMode): Promise<{ url: string }> {
  const parsed = extensionSchema.safeParse({ quantity, mode });
  if (!parsed.success) throw new AppError("invalid_extension", parsed.error.issues[0].message);
  const permit = await findPermit(token);
  if (!permit) throw new AppError("not_found", expectedReservationErrors.not_found);
  if (permit.status !== "active" || Date.parse(permit.endsAt) <= Date.now()) {
    throw new AppError("not_extendable", expectedReservationErrors.not_extendable);
  }
  const settings = await getSettings();
  const priced = checkoutQuote(settings, mode, quantity, permit.endsAt);
  const stripe = getStripe();
  const origin = siteOrigin();
  const { expiresAt, holdUntil } = deadlines();
  const reservation = await reserve<Reservation>(
    "SELECT * FROM reserve_extension($1,$2,$3,$4,$5,$6,$7,$8)",
    [permit.id, quantity, mode, priced.unitRateCents, priced.amountCents, permit.endsAt, priced.endsAt, holdUntil],
  );
  return openCheckout(stripe, origin, reservation, permit, settings, priced, expiresAt);
}

async function refundLatePayment(stripe: Stripe, orderId: string, paymentIntentId: string): Promise<void> {
  const [refund] = await query<Refund>("SELECT * FROM ensure_auto_refund($1)", [orderId]);
  if (refund.status === "succeeded") return;
  if (refund.status === "failed") throw new Error("The automatic Stripe refund failed.");

  const result = refund.stripeRefundId
    ? await stripe.refunds.retrieve(refund.stripeRefundId)
    : await stripe.refunds.create(
      { payment_intent: paymentIntentId, amount: refund.amountCents },
      { idempotencyKey: "auto-refund:" + orderId },
    );
  if (result.status === "succeeded") {
    await query("SELECT finish_refund($1,'succeeded',$2)", [refund.id, result.id]);
    return;
  }
  if (result.status === "failed" || result.status === "canceled") {
    await query("SELECT finish_refund($1,'failed',$2)", [refund.id, result.id]);
    throw new Error("The automatic Stripe refund failed.");
  }
  await query("UPDATE refunds SET stripe_refund_id=$2 WHERE id=$1 AND status='pending'", [refund.id, result.id]);
  throw new Error("The automatic Stripe refund is still pending.");
}

async function settle(stripe: Stripe, session: Stripe.Checkout.Session): Promise<SettlementOutcome> {
  if (session.payment_status !== "paid") throw new AppError("payment_unpaid", "Payment has not completed.");
  const orderId = session.metadata?.order_id;
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (!orderId || !paymentIntentId || !Number.isSafeInteger(session.amount_total)) {
    throw new Error("Stripe Checkout is missing payment information.");
  }

  const [{ outcome }] = await query<{ outcome: SettlementOutcome }>(
    "SELECT settle_order($1,$2,$3,$4) AS outcome",
    [orderId, session.id, paymentIntentId, session.amount_total],
  );
  if (outcome === "refund_due") await refundLatePayment(stripe, orderId, paymentIntentId);
  await runNotificationJob().catch((error) => console.error("Could not run the parking notification job", error));
  return outcome;
}

export async function settleCheckoutSession(sessionId: string): Promise<SettlementOutcome> {
  const stripe = getStripe();
  return settle(stripe, await stripe.checkout.sessions.retrieve(sessionId));
}

async function pendingOrder(token: string): Promise<Order | undefined> {
  const permitId = verifyPermitToken(token);
  if (!permitId) throw new AppError("not_found", expectedReservationErrors.not_found);
  const [order] = await query<Order>(`
    SELECT * FROM orders WHERE permit_id=$1 AND status='pending'
    ORDER BY created_at DESC, id LIMIT 1
  `, [permitId]);
  return order;
}

export async function releaseHold(token: string): Promise<void> {
  const order = await pendingOrder(token);
  if (!order) return;
  if (!order.stripeSessionId) throw new AppError("checkout_pending", "Checkout is still opening. Try again in a moment.");

  const stripe = getStripe();
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.expire(order.stripeSessionId);
  } catch (error) {
    session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
    if (session.status === "open") throw error;
  }
  if (session.status === "complete") {
    await settle(stripe, session);
    return;
  }
  if (session.status !== "expired") throw new Error("Stripe Checkout did not expire.");
  await query("SELECT void_order($1)", [order.id]);
}

export async function resumeCheckout(token: string): Promise<{ url: string }> {
  const order = await pendingOrder(token);
  if (!order?.stripeSessionId) throw new AppError("checkout_unavailable", "There is no checkout available to resume.");

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
  if (session.status === "complete") {
    await settle(stripe, session);
    return { url: siteOrigin() + "/p/" + token };
  }
  if (session.status === "open" && session.url && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > Date.now()) {
    return { url: session.url };
  }
  if (session.status === "expired") await query("SELECT void_order($1)", [order.id]);
  throw new AppError("checkout_unavailable", "This checkout is no longer available.");
}

