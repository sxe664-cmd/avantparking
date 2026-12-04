import "server-only";
import type Stripe from "stripe";
import { query } from "../db";
import type { RefundStatus } from "../types";

export async function recordStripeRefund(id: string, refund: Stripe.Refund): Promise<void> {
  const status: RefundStatus = refund.status === "succeeded" ? "succeeded"
    : refund.status === "failed" || refund.status === "canceled" ? "failed" : "pending";
  await query("SELECT finish_refund($1,$2,$3)", [id, status, refund.id]);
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
  if (local) await recordStripeRefund(local.id, refund);
}
