import "server-only";
import type Stripe from "stripe";
import { DB_QUERY_BUDGET_MS, query } from "../db";
import type { Refund, RefundStatus } from "../types";
import { reportIncident, retryRefundAlerts } from "./incidents";
import { getStripe, stripeIdempotencyKey, STRIPE_REQUEST_TIMEOUT_MS } from "./stripe";

type StripeReservation = Pick<Refund, "id" | "amountCents" | "staffId"> & { stripeIdempotencyKey?: string | null };
type ReservedRefund = Refund & { stripeIdempotencyKey: string | null };

const stripeWriteBudgetMs = STRIPE_REQUEST_TIMEOUT_MS + DB_QUERY_BUDGET_MS;
const reservationBudgetMs = DB_QUERY_BUDGET_MS + stripeWriteBudgetMs;

export async function submitStripeRefund(stripe: Stripe, refund: StripeReservation, paymentIntent: string): Promise<void> {
  const key = refund.stripeIdempotencyKey ?? (refund.staffId ? refund.id : `auto-refund:${refund.id}`);
  let result: Stripe.Refund;
  try {
    result = await stripe.refunds.create({
      payment_intent: paymentIntent,
      amount: refund.amountCents,
      // Pre-metadata reservations must replay the original parameters with their original key.
      metadata: refund.stripeIdempotencyKey ? undefined : { parking_refund_id: refund.id },
    }, { idempotencyKey: stripeIdempotencyKey(key) });
  } catch (error) {
    const failure = error as { type?: string; statusCode?: number };
    if (failure.type === "StripeInvalidRequestError" && (failure.statusCode === 400 || failure.statusCode === 404)) {
      await finishRefund(refund.id, "failed", null, error);
    }
    throw error;
  }
  await recordStripeRefund(refund.id, result);
}

async function recoverRefund(stripe: Stripe, refund: ReservedRefund, paymentIntent: string, deadline = Infinity): Promise<void> {
  if (deadline - performance.now() < stripeWriteBudgetMs) return;
  if (refund.stripeRefundId) {
    await recordStripeRefund(refund.id, await stripe.refunds.retrieve(refund.stripeRefundId));
    return;
  }

  let legacyMatch = false;
  for await (const remote of stripe.refunds.list({ payment_intent: paymentIntent, limit: 100 })) {
    if (remote.metadata?.parking_refund_id === refund.id) {
      if (remote.amount !== refund.amountCents) throw new Error(`Stripe amount mismatch for refund ${refund.id}`);
      await recordStripeRefund(refund.id, remote);
      return;
    }
    if (!remote.metadata?.parking_refund_id && remote.amount === refund.amountCents) legacyMatch = true;
    if (deadline - performance.now() < stripeWriteBudgetMs) return;
  }
  // An older automatic refund may have reached Stripe before we sent local IDs in metadata.
  if (refund.stripeIdempotencyKey && legacyMatch && Date.now() - Date.parse(refund.createdAt) >= 23 * 3_600_000) {
    throw new Error(`Legacy refund ${refund.id} needs manual reconciliation`);
  }
  if (deadline - performance.now() >= stripeWriteBudgetMs) await submitStripeRefund(stripe, refund, paymentIntent);
}

export async function refundLatePayment(stripe: Stripe, orderId: string, paymentIntent: string, deadline = Infinity): Promise<void> {
  if (deadline - performance.now() < reservationBudgetMs) return;
  const [refund] = await query<ReservedRefund>("SELECT * FROM ensure_auto_refund($1) WHERE id IS NOT NULL", [orderId]);
  if (!refund || refund.stripeRefundId) return;
  if (Date.now() - Date.parse(refund.createdAt) >= 120_000) {
    await recoverRefund(stripe, refund, paymentIntent, deadline);
  } else {
    await submitStripeRefund(stripe, refund, paymentIntent);
  }
}

export async function runRefundJob(deadline: number): Promise<void> {
  if (deadline - performance.now() < reservationBudgetMs) return;
  try { await retryRefundAlerts(); } catch (error) { reportIncident({ kind: "scheduled_job_failed", job: "refund", error }); }
  const pending = await query<ReservedRefund & { paymentIntent: string }>(`
    WITH due AS (
      SELECT r.id, o.stripe_payment_intent_id AS payment_intent
      FROM refunds r JOIN orders o ON o.id=r.order_id
      WHERE r.status='pending' AND o.method='stripe' AND o.stripe_payment_intent_id IS NOT NULL
        AND coalesce(r.last_stripe_check_at,r.created_at)<now()-interval '2 minutes'
      ORDER BY coalesce(r.last_stripe_check_at,r.created_at),r.id LIMIT 10 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE refunds r SET last_stripe_check_at=now() FROM due WHERE r.id=due.id RETURNING r.*,due.payment_intent
  `);
  const results = await Promise.allSettled(pending.map(async (refund) => recoverRefund((await getStripe()), refund, refund.paymentIntent, deadline)));

  if (deadline - performance.now() >= DB_QUERY_BUDGET_MS + reservationBudgetMs) {
    const automatic = await query<{ id: string; paymentIntent: string }>(`
      SELECT o.id,o.stripe_payment_intent_id AS payment_intent FROM orders o
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE status='pending') AS pending,
          count(*) FILTER (WHERE status='failed' AND staff_id IS NULL AND reason='Late payment could not be applied') AS failures,
          coalesce(sum(amount_cents) FILTER (WHERE status='succeeded'),0) AS refunded
        FROM refunds WHERE order_id=o.id
      ) r
      WHERE o.status='refund_due' AND o.method='stripe' AND o.stripe_payment_intent_id IS NOT NULL
        AND r.pending=0 AND r.failures<3 AND r.refunded<o.amount_cents
      ORDER BY o.paid_at,o.id LIMIT 10
    `);
    results.push(...await Promise.allSettled(automatic.map(async (order) =>
      refundLatePayment((await getStripe()), order.id, order.paymentIntent, deadline))));
  }
  const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, "Refund recovery failed");
}

export async function recordStripeRefund(id: string, refund: Stripe.Refund): Promise<void> {
  const status: RefundStatus = refund.status === "succeeded" ? "succeeded"
    : refund.status === "failed" || refund.status === "canceled" ? "failed" : "pending";
  await finishRefund(id, status, refund.id);
}

type ChangedRefund = { id: string; orderId: string; status: RefundStatus; stripeRefundId: string | null };

function reportFailedRefund(refund: ChangedRefund | undefined, error?: unknown): void {
  if (refund?.status === "failed") {
    reportIncident({ kind: "refund_failed", refundId: refund.id, orderId: refund.orderId,
      stripeRefundId: refund.stripeRefundId ?? undefined, error });
  }
}

async function finishRefund(id: string, status: RefundStatus, stripeRefundId: string | null, error?: unknown): Promise<void> {
  const [changed] = await query<ChangedRefund>("SELECT * FROM finish_refund($1,$2,$3) WHERE id IS NOT NULL", [id, status, stripeRefundId]);
  reportFailedRefund(changed, error);
}

export async function reconcileStripeRefund(refund: Stripe.Refund): Promise<void> {
  const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  const [local] = await query<{ id: string }>(`
    SELECT r.id FROM refunds r JOIN orders o ON o.id=r.order_id
    WHERE r.stripe_refund_id=$1 OR (
      r.stripe_refund_id IS NULL AND r.id::text=$2
      AND r.amount_cents=$3 AND o.stripe_payment_intent_id=$4
    ) ORDER BY (r.stripe_refund_id IS NOT NULL) DESC LIMIT 1
  `, [refund.id, refund.metadata?.parking_refund_id ?? null, refund.amount, paymentIntentId]);
  if (local) {
    await recordStripeRefund(local.id, refund);
  } else if (paymentIntentId && !refund.metadata?.parking_refund_id) {
    const status: RefundStatus = refund.status === "succeeded" ? "succeeded"
      : refund.status === "failed" || refund.status === "canceled" ? "failed" : "pending";
    // Legacy submissions have no metadata; recovery must identify them before importing Dashboard refunds.
    const [changed] = await query<ChangedRefund>(`WITH eligible AS MATERIALIZED (SELECT $1::text AS payment_intent WHERE NOT EXISTS (
      SELECT 1 FROM refunds r JOIN orders o ON o.id=r.order_id
      WHERE o.stripe_payment_intent_id=$1 AND r.status='pending'
        AND r.stripe_refund_id IS NULL AND r.stripe_idempotency_key IS NOT NULL
    )) SELECT changed.* FROM eligible CROSS JOIN LATERAL record_external_refund(eligible.payment_intent,$2,$3,$4,$5) changed WHERE changed.id IS NOT NULL`, [paymentIntentId, refund.id, refund.amount, status, refund.created ? new Date(refund.created * 1_000) : null]);
    reportFailedRefund(changed);
  }
}
