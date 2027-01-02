import 'server-only';
import type { Tx } from '@/lib/sqlite';
import type { Order, Refund, RefundStatus } from '@/lib/types';
import { AppError } from './errors';

const automaticReason = 'Late payment could not be applied';
type ReservedRefund = Refund & { stripeIdempotencyKey: string | null };
type StripeOrder = { id: string; paymentIntent: string };

export function requestRefund(tx: Tx, { orderId, amountCents, reason, staffId }: {
  orderId: string; amountCents: number; reason: string; staffId: string | null;
}): string {
  const [order] = tx.query<Order>('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!order) throw new AppError('not_found', 'not_found');
  const [{ used }] = tx.query<{ used: number }>(`SELECT coalesce(sum(amount_cents),0) AS used
    FROM refunds WHERE order_id=$1 AND status IN ('pending','succeeded')`, [orderId]);
  if ((order.status !== 'paid' && order.status !== 'refund_due') || !(amountCents > 0) || used + amountCents > order.amountCents) {
    throw new AppError('over_refund', 'over_refund');
  }

  const id = crypto.randomUUID();
  tx.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,staff_id,created_at,property_id)
    VALUES ($1,$2,$3,'pending',$4,$5,$6,current_property())`, [id, orderId, amountCents, reason, staffId, tx.now]);
  tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id)
    VALUES ($1,$2,$3,'refund',$4,$5,current_property())`,
  [crypto.randomUUID(), order.permitId, staffId ?? 'system', JSON.stringify({ refund_id: id, amount_cents: amountCents, reason }), tx.now]);
  return id;
}

export function ensureAutoRefund(tx: Tx, orderId: string): ReservedRefund | undefined {
  const [order] = tx.query<Order>('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!order) throw new AppError('not_found', 'not_found');
  if (order.status !== 'refund_due') throw new AppError('settlement_mismatch', 'settlement_mismatch');

  const [reserved] = tx.query<ReservedRefund>(`SELECT * FROM refunds WHERE order_id=$1 AND staff_id IS NULL
    AND reason=$2 AND status='pending' AND stripe_refund_id IS NULL LIMIT 1`, [orderId, automaticReason]);
  if (reserved) return reserved;

  const [{ pending, failures, refunded }] = tx.query<{ pending: number; failures: number; refunded: number }>(`
    SELECT count(*) FILTER (WHERE status='pending') AS pending,
      count(*) FILTER (WHERE status='failed' AND staff_id IS NULL AND reason=$2) AS failures,
      coalesce(sum(amount_cents) FILTER (WHERE status='succeeded'),0) AS refunded
    FROM refunds WHERE order_id=$1`, [orderId, automaticReason]);
  if (pending || failures >= 3 || refunded >= order.amountCents) return undefined;

  const id = requestRefund(tx, { orderId, amountCents: order.amountCents - refunded, reason: automaticReason, staffId: null });
  return tx.query<ReservedRefund>('SELECT * FROM refunds WHERE id=$1', [id])[0];
}

export function finishRefund(tx: Tx, { refundId, status, stripeRefundId }: {
  refundId: string; status: RefundStatus; stripeRefundId: string | null;
}): ReservedRefund | undefined {
  if (!tx.query('SELECT id FROM refunds WHERE id=$1', [refundId]).length) throw new AppError('not_found', 'not_found');
  if (!['pending', 'succeeded', 'failed'].includes(status)) throw new AppError('settlement_mismatch', 'settlement_mismatch');

  return tx.query<ReservedRefund>(`UPDATE main.refunds SET status=$2,stripe_refund_id=$3
    WHERE id=$1 AND (stripe_refund_id IS NULL OR stripe_refund_id=$3)
      AND (status='pending' OR (status='succeeded' AND $2='failed' AND stripe_refund_id IS NOT NULL))
    RETURNING *`, [refundId, status, stripeRefundId])[0];
}

export function recordExternalRefund(tx: Tx, { paymentIntentId, stripeRefundId, amountCents, status, createdAt }: {
  paymentIntentId: string; stripeRefundId: string; amountCents: number; status: RefundStatus; createdAt: string | null;
}): ReservedRefund | undefined {
  if (tx.query(`SELECT 1 FROM refunds r JOIN orders o ON o.id=r.order_id
    WHERE o.stripe_payment_intent_id=$1 AND r.status='pending'
      AND r.stripe_refund_id IS NULL AND r.stripe_idempotency_key IS NOT NULL LIMIT 1`, [paymentIntentId]).length) return undefined;

  const [order] = tx.query<{ id: string }>(`SELECT id FROM orders WHERE stripe_payment_intent_id=$1 AND method='stripe' LIMIT 1`, [paymentIntentId]);
  if (!order) return undefined;
  if (!(amountCents > 0) || !['pending', 'succeeded', 'failed'].includes(status)) {
    throw new AppError('settlement_mismatch', 'settlement_mismatch');
  }

  const [existing] = tx.query<{ id: string }>('SELECT id FROM refunds WHERE stripe_refund_id=$1', [stripeRefundId]);
  const refundId = existing?.id ?? crypto.randomUUID();
  if (!existing) {
    tx.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,stripe_refund_id,reason,staff_id,created_at,property_id)
      VALUES ($1,$2,$3,'pending',$4,'Refunded in Stripe',NULL,$5,current_property())`,
    [refundId, order.id, amountCents, stripeRefundId, createdAt ?? tx.now]);
  }
  return finishRefund(tx, { refundId, status, stripeRefundId });
}

export function findStripeRefund(tx: Tx, { stripeRefundId, localRefundId, amountCents, paymentIntentId }: {
  stripeRefundId: string; localRefundId: string | null; amountCents: number | null; paymentIntentId?: string | null;
}): string | undefined {
  return tx.query<{ id: string }>(`SELECT r.id FROM refunds r JOIN orders o ON o.id=r.order_id
    WHERE r.stripe_refund_id=$1 OR (
      r.stripe_refund_id IS NULL AND r.id=$2 AND r.amount_cents=$3 AND o.stripe_payment_intent_id=$4
    ) ORDER BY (r.stripe_refund_id IS NOT NULL) DESC LIMIT 1`,
  [stripeRefundId, localRefundId, amountCents, paymentIntentId ?? null])[0]?.id;
}

export function claimPendingRefunds(tx: Tx): (ReservedRefund & { paymentIntent: string })[] {
  const cutoff = new Date(Date.parse(tx.now) - 120_000).toISOString();
  const due = tx.query<ReservedRefund & { paymentIntent: string }>(`
    SELECT r.*,o.stripe_payment_intent_id AS payment_intent FROM refunds r JOIN orders o ON o.id=r.order_id
    WHERE r.status='pending' AND o.method='stripe' AND o.stripe_payment_intent_id IS NOT NULL
      AND coalesce(r.last_stripe_check_at,r.created_at)<$1
    ORDER BY coalesce(r.last_stripe_check_at,r.created_at),r.id LIMIT 10`, [cutoff]);
  if (due.length) {
    tx.query(`UPDATE main.refunds SET last_stripe_check_at=$1
      WHERE property_id=current_property() AND id IN (SELECT value FROM json_each($2))`,
    [tx.now, JSON.stringify(due.map(row => row.id))]);
  }
  return due.map(row => ({ ...row, lastStripeCheckAt: tx.now }));
}

export function dueAutomaticRefunds(tx: Tx): StripeOrder[] {
  return tx.query<StripeOrder>(`SELECT o.id,o.stripe_payment_intent_id AS payment_intent FROM orders o
    WHERE o.status='refund_due' AND o.method='stripe' AND o.stripe_payment_intent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM refunds WHERE order_id=o.id AND status='pending')
      AND (SELECT count(*) FROM refunds WHERE order_id=o.id AND status='failed' AND staff_id IS NULL AND reason=$1)<3
      AND (SELECT coalesce(sum(amount_cents),0) FROM refunds WHERE order_id=o.id AND status='succeeded')<o.amount_cents
    ORDER BY o.paid_at NULLS LAST,o.id LIMIT 10`, [automaticReason]);
}
