import { TERMS_VERSION } from "@/components/guest/quote-confirmation";
import "server-only";
import { CHECKOUT_HOLD_MINUTES } from "../parking";
import { reportIncident } from "@/lib/server/incidents";
import type Stripe from "stripe";
import { DB_QUERY_BUDGET_MS, currentPropertyId, query } from "../db";
import { refundLatePayment } from "./refunds";
import { PERMIT_COLUMNS } from "./permit-columns";
import { formatDateTime } from "../format";
import { quote } from "../pricing";
import { createPermitToken, verifyPermitToken } from "../token";
import type { GuestPermit, Order, ParkingMode, Permit, Quote, RegistrationInput, Settings, SettlementOutcome } from "../types";
import { extensionSchema, registrationSchema } from "../validation";
import { AppError } from "./errors";
import { scheduleNotifications } from "./notifications";
import { getStripeAccount } from "./stripe-account";
import { getSettings } from "./settings";
import { getStripe, stripeIdempotencyKey, STRIPE_REQUEST_TIMEOUT_MS } from "./stripe";

type Reservation = { orderId: string; replacedSessionIds: string[] };
// The only list of failure wording guests see. A code missing here shows a generic message.
export const expectedReservationErrors: Record<string, string> = {
  payments_not_configured: "This lot is not taking payments yet.",
  terms_changed: "The terms changed. Review them and try again.",
  property_not_found: "This parking page doesn’t exist. Scan the parking sign at your lot, or ask the front desk.",
  already_extended: "Your previous payment already added time. Refresh your permit to see the new end time before paying again.",
  checkout_replaced: "This checkout is no longer available. Please try again.",
  checkout_pending: "Checkout is still opening. Try again in a moment.",
  checkout_unavailable: "This checkout is no longer available.",
  invalid_quote: "This duration or price is not available. Choose another or ask the front desk.",
  invalid_license_plate: "Enter a license plate with 2 to 8 letters or numbers.",
  vehicle_make_required: "Enter a vehicle make.",
  invalid_phone: "Enter a valid phone number.",
  already_has_parking: "This car already has parking. Add time from your parking permit on this phone or the link in your confirmation email, or ask the front desk.",
  capacity_full: "Parking is currently full. Please contact the front desk or try again later.",
  not_found: "Parking permit not found.",
  not_extendable: "This permit can no longer be extended. Refresh this page or register again.",
  stale_quote: "Your permit has changed. Refresh this page to see the latest end time before paying.",
};

export async function requireCheckoutCharges(): Promise<void> {
  if (!(await getStripeAccount())?.chargesEnabled) {
    throw new AppError("payments_not_configured", expectedReservationErrors.payments_not_configured);
  }
}

async function checkoutStripe(): Promise<Stripe> {
  try { return await getStripe(); }
  catch (error) {
    if (error instanceof AppError && error.code === "payments_not_configured") {
      throw new AppError(error.code, expectedReservationErrors.payments_not_configured);
    }
    throw error;
  }
}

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
    if (error instanceof RangeError) throw new AppError("invalid_quote", expectedReservationErrors.invalid_quote);
    throw error;
  }
  if (priced.amountCents < 50 || priced.amountCents > 99_999_999) {
    throw new AppError("invalid_quote", expectedReservationErrors.invalid_quote);
  }
  return priced;
}


function deadlines() {
  const expiresAt = Math.ceil(Date.now() / 1000) + 31 * 60;
  return { expiresAt, holdUntil: new Date(Date.now() + CHECKOUT_HOLD_MINUTES * 60_000).toISOString() };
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
  origin: string, reservation: Reservation, permit: Pick<Permit, "id" | "email">,
  settings: Settings, priced: Quote, expiresAt: number, initial = false,
): Promise<{ url: string }> {
  const { orderId, replacedSessionIds } = reservation;
  let stripe: Stripe | undefined;
  let session: Stripe.Checkout.Session | undefined;
  try {
    await requireCheckoutCharges();
    stripe = await checkoutStripe();
    for (const id of replacedSessionIds) {
      let replaced: Stripe.Checkout.Session | undefined;
      try {
        await stripe.checkout.sessions.expire(id);
      } catch (error) {
        reportIncident({ kind: "checkout_expiry_failed", error, stripeSessionId: id, orderId });
        replaced = await stripe.checkout.sessions.retrieve(id);
      }
      if (replaced?.status === "complete" && replaced.payment_status === "paid") {
        // Free the replacement's hold before settling the paid checkout.
        await query("SELECT void_order($1)", [orderId]);
        await settle(stripe, replaced);
        const [active] = await query<{ id: string }>(`SELECT p.id FROM permits p JOIN orders o ON o.permit_id=p.id
          WHERE o.stripe_session_id=$1 AND p.status='active' AND p.ends_at>now()`, [id]);
        if (active) {
          const code = initial ? "already_has_parking" : "already_extended";
          throw new AppError(code, expectedReservationErrors[code]);
        }
        throw new AppError("checkout_replaced", expectedReservationErrors.checkout_replaced);
      }
    }
    const returnUrl = origin + "/p/" + createPermitToken(permit.id);
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      wallet_options: { link: { display: "never" } },
      adaptive_pricing: { enabled: false },
      customer_email: permit.email,
      client_reference_id: orderId,
      metadata: { order_id: orderId, property: String(currentPropertyId()) },
      expires_at: expiresAt,
      success_url: returnUrl + "?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: returnUrl + "?checkout=cancelled",
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: priced.amountCents,
          product_data: {
            name: /\bparking\s*$/i.test(settings.propertyName) ? settings.propertyName : settings.propertyName + " parking",
            description: "Valid until " + formatDateTime(priced.endsAt, settings.timezone),
          },
        },
      }],
    }, { idempotencyKey: stripeIdempotencyKey("checkout:" + orderId) });
    if (!session.url) throw new Error("Stripe did not return a Checkout URL.");

    const saved = await query<{ id: string }>(`
      UPDATE orders SET stripe_session_id=$2
      WHERE id=$1 AND status='pending' AND hold_expires_at>now() RETURNING id
    `, [orderId, session.id]);
    if (!saved.length) throw new AppError("checkout_replaced", expectedReservationErrors.checkout_replaced);
    await requireCheckoutCharges();
    return { url: session.url };
  } catch (error) {
    if (session && stripe) {
      await stripe.checkout.sessions.expire(session.id)
        .catch((failure) => reportIncident({ kind: "checkout_expiry_failed", error: failure, stripeSessionId: session!.id, orderId }));
    }
    await query("SELECT void_order($1)", [orderId]);
    throw error;
  }
}

/** termsVersion is the version the guest ticked "I agree" for; there is no default, so no caller can book without it. */
export async function startCheckout(registrationInput: RegistrationInput, termsVersion: string): Promise<{ url: string; token: string }> {
  if (termsVersion !== TERMS_VERSION) throw new AppError("terms_changed", expectedReservationErrors.terms_changed);
  const parsed = registrationSchema.safeParse(registrationInput);
  if (!parsed.success) throw new AppError("invalid_registration", parsed.error.issues[0].message);
  const { plate, make, email, mode, quantity } = parsed.data;
  const settings = await getSettings();
  const priced = checkoutQuote(settings, mode, quantity, new Date());
  await requireCheckoutCharges();
  const origin = siteOrigin();
  const { expiresAt, holdUntil } = deadlines();
  const reservation = await reserve<Reservation & { permitId: string }>(
    // The three NULLs are room, color and phone, which guests are not asked for.
    "SELECT * FROM reserve_guest_permit(NULL,$1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11)",
    [plate, make, email, mode, quantity, priced.unitRateCents,
      priced.amountCents, priced.startsAt, priced.endsAt, holdUntil, termsVersion],
  );
  const { url } = await openCheckout(origin, reservation, { id: reservation.permitId, email }, settings, priced, expiresAt, true);
  return { url, token: createPermitToken(reservation.permitId) };
}

async function findPermit(token: string): Promise<Permit | null> {
  const id = verifyPermitToken(token);
  if (!id) return null;
  const [permit] = await query<Permit>(`SELECT ${PERMIT_COLUMNS} FROM permits WHERE id=$1`, [id]);
  return permit ?? null;
}

export async function getPermitByToken(token: string): Promise<GuestPermit | null> {
  const permit = await findPermit(token);
  if (!permit) return null;
  const orders = await query<GuestPermit["orders"][number]>(`
    SELECT o.*,r.refunded_cents,CASE
      WHEN r.pending THEN 'pending'
      WHEN r.refunded_cents>0 AND r.refunded_cents>=o.amount_cents THEN 'succeeded'
      WHEN r.failed THEN 'failed'
      WHEN o.status<>'refund_due' AND r.refunded_cents>0 THEN 'succeeded'
      ELSE 'none' END AS refund_state
    FROM orders o CROSS JOIN LATERAL (
      SELECT coalesce(sum(amount_cents) FILTER (WHERE status='succeeded'),0)::int AS refunded_cents,
        bool_or(status='pending') AS pending,bool_or(status='failed') AS failed
      FROM refunds WHERE order_id=o.id
    ) r WHERE o.permit_id=$1 ORDER BY o.created_at DESC,o.id
  `, [permit.id]);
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
  await requireCheckoutCharges();
  const origin = siteOrigin();
  const { expiresAt, holdUntil } = deadlines();
  const reservation = await reserve<Reservation>(
    "SELECT * FROM reserve_extension($1,$2,$3,$4,$5,$6,$7,$8)",
    [permit.id, quantity, mode, priced.unitRateCents, priced.amountCents, permit.endsAt, priced.endsAt, holdUntil],
  );
  return openCheckout(origin, reservation, permit, settings, priced, expiresAt);
}

async function settle(stripe: Stripe, session: Stripe.Checkout.Session, deadline = Infinity): Promise<SettlementOutcome> {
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
  if (outcome === "refund_due") await refundLatePayment(stripe, orderId, paymentIntentId, deadline);
  if (deadline === Infinity) await scheduleNotifications();
  return outcome;
}

export async function settleCheckoutSession(sessionId: string): Promise<SettlementOutcome> {
  const stripe = (await checkoutStripe());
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
  if (!order.stripeSessionId) throw new AppError("checkout_pending", expectedReservationErrors.checkout_pending);

  const stripe = (await checkoutStripe());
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
  if (!order?.stripeSessionId) throw new AppError("checkout_unavailable", expectedReservationErrors.checkout_unavailable);

  const stripe = (await checkoutStripe());
  const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
  if (session.status === "complete") {
    await settle(stripe, session);
    return { url: siteOrigin() + "/p/" + token };
  }
  if (session.status === "open" && session.url && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > Date.now()) {
    if (!(await getStripeAccount())?.chargesEnabled) {
      throw new AppError("payments_not_configured", expectedReservationErrors.payments_not_configured);
    }
    return { url: session.url };
  }
  if (session.status === "expired") await query("SELECT void_order($1)", [order.id]);
  throw new AppError("checkout_unavailable", expectedReservationErrors.checkout_unavailable);
}


export async function runCheckoutJob(deadline: number): Promise<void> {
  const operationBudget = 2 * STRIPE_REQUEST_TIMEOUT_MS + 2 * DB_QUERY_BUDGET_MS;
  if (deadline - performance.now() < DB_QUERY_BUDGET_MS + operationBudget) return;
  const orders = await query<Pick<Order, "id" | "stripeSessionId" | "status" | "holdExpiresAt"> & { stripeSessionId: string }>(`
    WITH due AS (
      SELECT id FROM orders
      WHERE method='stripe' AND stripe_session_id IS NOT NULL
        AND status IN ('pending','void') AND stripe_session_closed_at IS NULL
        AND (coalesce(last_stripe_check_at,created_at)<now()-interval '2 minutes'
          OR (hold_expires_at<=now() AND (last_stripe_check_at IS NULL OR last_stripe_check_at<hold_expires_at)))
      ORDER BY coalesce(last_stripe_check_at,created_at),id LIMIT 10 FOR UPDATE SKIP LOCKED
    ) UPDATE orders o SET last_stripe_check_at=now() FROM due WHERE o.id=due.id RETURNING o.*
  `);
  const results = await Promise.allSettled(orders.map(async (order) => {
    if (deadline - performance.now() < operationBudget) return;
    const stripe = (await checkoutStripe());
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
    } catch (error) {
      // This Stripe key cannot see it, as with test checkouts after going live. Ask for a few days, then stop.
      if ((error as { code?: string }).code !== "resource_missing") throw error;
      reportIncident({ kind: "checkout_missing", error, orderId: order.id, stripeSessionId: order.stripeSessionId });
      await query("UPDATE orders SET stripe_session_closed_at=now() WHERE id=$1 AND created_at<now()-interval '3 days'", [order.id]);
      return;
    }
    if (session.status === "complete" && session.payment_status === "paid") {
      await settle(stripe, session, deadline);
      return;
    }
    if (session.status === "open" && (order.status === "void" || (order.holdExpiresAt && Date.parse(order.holdExpiresAt) <= Date.now()))) {
      session = await stripe.checkout.sessions.expire(session.id);
    }
    if (session.status === "expired") {
      await query("SELECT void_order($1)", [order.id]);
      await query("UPDATE orders SET stripe_session_closed_at=now() WHERE id=$1", [order.id]);
    }
  }));
  const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, "Checkout recovery failed");
}
