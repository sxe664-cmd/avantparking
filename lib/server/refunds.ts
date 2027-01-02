import "server-only";
import type Stripe from "stripe";
import { DB_QUERY_BUDGET_MS } from "../db";
import { transaction } from "../sqlite";
import type { Refund, RefundStatus } from "../types";
import { reportIncident, retryRefundAlerts } from "./incidents";
import * as refundRecords from "./refund-records";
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
  const refund = transaction(tx => refundRecords.ensureAutoRefund(tx, orderId));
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
  const pending = transaction(refundRecords.claimPendingRefunds);
  const results = await Promise.allSettled(pending.map(async (refund) => recoverRefund((await getStripe()), refund, refund.paymentIntent, deadline)));

  if (deadline - performance.now() >= DB_QUERY_BUDGET_MS + reservationBudgetMs) {
    const automatic = transaction(refundRecords.dueAutomaticRefunds);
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
  const changed = transaction(tx => refundRecords.finishRefund(tx, { refundId: id, status, stripeRefundId }));
  reportFailedRefund(changed, error);
}

export async function reconcileStripeRefund(refund: Stripe.Refund): Promise<void> {
  const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  const localId = transaction(tx => refundRecords.findStripeRefund(tx, {
    stripeRefundId: refund.id, localRefundId: refund.metadata?.parking_refund_id ?? null,
    amountCents: refund.amount ?? null, paymentIntentId,
  }));
  if (localId) {
    await recordStripeRefund(localId, refund);
  } else if (paymentIntentId && !refund.metadata?.parking_refund_id) {
    const status: RefundStatus = refund.status === "succeeded" ? "succeeded"
      : refund.status === "failed" || refund.status === "canceled" ? "failed" : "pending";
    // Legacy submissions have no metadata; recovery must identify them before importing Dashboard refunds.
    const changed = transaction(tx => refundRecords.recordExternalRefund(tx, {
      paymentIntentId, stripeRefundId: refund.id, amountCents: refund.amount, status,
      createdAt: refund.created ? new Date(refund.created * 1_000).toISOString() : null,
    }));
    reportFailedRefund(changed);
  }
}
