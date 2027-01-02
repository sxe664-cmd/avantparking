import 'server-only';
import type { Tx } from '@/lib/sqlite';
import type { Order, ParkingMode, Permit, SettlementOutcome } from '@/lib/types';
import { AppError } from './errors';

export const bookingRefusals = ['invalid_license_plate', 'vehicle_make_required', 'already_has_parking', 'capacity_full', 'not_found', 'not_extendable', 'stale_quote'] as const;

function refuse(code: typeof bookingRefusals[number]): never {
  throw new AppError(code, code);
}

function capacity(tx: Tx): number {
  const [settings] = tx.query<{ capacity: number }>('SELECT capacity FROM settings');
  if (!settings) throw new Error('Parking settings are missing.');
  return settings.capacity;
}

// The one occupancy rule: $1 is now and p is the permit.
export const occupies = `(
  (p.status='active' AND p.ends_at>$1) OR EXISTS (
    SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending' AND o.hold_expires_at>$1
      AND (p.status='pending' OR o.kind='extension')
  )
)`;

export function occupiedCount(tx: Tx): number {
  return tx.query<{ count: number }>(`SELECT count(*) AS count FROM permits p WHERE ${occupies}`, [tx.now])[0].count;
}

type CheckoutQuote = { mode: ParkingMode; quantity: number; unitRateCents: number; amountCents: number; holdUntil: string };

export function reserveGuestPermit(tx: Tx, {
  plate, make, email, mode, quantity, unitRateCents, amountCents, startsAt, endsAt, holdUntil, termsVersion,
}: CheckoutQuote & {
  plate: string | null; make: string | null; email: string; startsAt: string; endsAt: string; termsVersion: string;
}): { permitId: string; orderId: string; replacedSessionIds: string[] } {
  const vehicleMake = make?.trim();
  if (plate == null || !/^[A-Z0-9]{2,8}$/.test(plate)) refuse('invalid_license_plate');
  if (!vehicleMake) refuse('vehicle_make_required');

  const limit = capacity(tx);
  if (tx.query(`SELECT 1 FROM permits WHERE plate=$1 AND lower(email)=lower($2)
    AND status='active' AND ends_at>$3 LIMIT 1`, [plate, email, tx.now]).length) refuse('already_has_parking');

  const replaced = tx.query<{ stripeSessionId: string | null }>(`UPDATE main.orders SET status='void'
    WHERE status='pending' AND permit_id IN (
      SELECT id FROM permits WHERE plate=$1 AND lower(email)=lower($2) AND status='pending'
    ) RETURNING stripe_session_id`, [plate, email]);
  tx.query(`UPDATE main.permits SET status='void' WHERE plate=$1 AND lower(email)=lower($2)
    AND status='pending' AND property_id=current_property()`, [plate, email]);

  if (occupiedCount(tx) >= limit) refuse('capacity_full');

  const permitId = crypto.randomUUID();
  const orderId = crypto.randomUUID();
  const code = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id)
    VALUES ($1,$2,$3,$4,$5,$6,'pending','online',$7,$8,$9,current_property())`,
  [permitId, code, plate, vehicleMake, email, mode, startsAt, endsAt, tx.now]);
  tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,
    status,hold_expires_at,terms_version,terms_accepted_at,created_at,property_id)
    VALUES ($1,$2,'initial','stripe',$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,current_property())`,
  [orderId, permitId, quantity, mode, unitRateCents, amountCents, endsAt, holdUntil, termsVersion, tx.now, tx.now]);

  return { permitId, orderId, replacedSessionIds: replaced.flatMap(({ stripeSessionId }) => stripeSessionId === null ? [] : [stripeSessionId]) };
}

export function reserveExtension(tx: Tx, {
  permitId, quantity, mode, unitRateCents, amountCents, previousEndsAt, newEndsAt, holdUntil,
}: CheckoutQuote & { permitId: string; previousEndsAt: string; newEndsAt: string }): {
  orderId: string; replacedSessionIds: string[];
} {
  const [permit] = tx.query<Pick<Permit, 'status' | 'endsAt'>>('SELECT status,ends_at FROM permits WHERE id=$1', [permitId]);
  if (!permit) refuse('not_found');
  if (permit.status !== 'active' || permit.endsAt <= tx.now) refuse('not_extendable');
  if (permit.endsAt !== previousEndsAt) refuse('stale_quote');

  const replaced = tx.query<{ stripeSessionId: string }>(`SELECT stripe_session_id FROM orders WHERE permit_id=$1
    AND kind='extension' AND stripe_session_id IS NOT NULL
    AND (status='pending' OR (status='void' AND stripe_session_closed_at IS NULL))`, [permitId]);
  tx.query(`UPDATE main.orders SET status='void'
    WHERE permit_id=$1 AND kind='extension' AND status='pending'`, [permitId]);

  const orderId = crypto.randomUUID();
  tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,
    previous_ends_at,new_ends_at,status,hold_expires_at,created_at,property_id)
    VALUES ($1,$2,'extension','stripe',$3,$4,$5,$6,$7,$8,'pending',$9,$10,current_property())`,
  [orderId, permitId, quantity, mode, unitRateCents, amountCents, previousEndsAt, newEndsAt, holdUntil, tx.now]);

  return { orderId, replacedSessionIds: replaced.map(({ stripeSessionId }) => stripeSessionId) };
}

export function settleOrder(tx: Tx, { orderId, sessionId, paymentIntentId, amountCents }: {
  orderId: string; sessionId: string; paymentIntentId: string; amountCents: number;
}): SettlementOutcome {
  const limit = capacity(tx);
  const [order] = tx.query<Order>('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!order) refuse('not_found');
  if (order.method !== 'stripe' || order.amountCents !== amountCents || order.stripeSessionId !== sessionId) {
    throw new AppError('settlement_mismatch', 'settlement_mismatch');
  }
  if (order.status === 'paid') return 'already_settled';
  if (order.status === 'refund_due') return 'refund_due';

  const [permit] = tx.query<Pick<Permit, 'plate' | 'email' | 'status' | 'endsAt'>>(
    'SELECT plate,email,status,ends_at FROM permits WHERE id=$1', [order.permitId]);
  let appliedEnd = permit.endsAt;
  if (order.kind === 'extension') {
    const previousEnd = order.previousEndsAt!;
    appliedEnd = permit.endsAt === previousEnd ? order.newEndsAt : new Date(
      Date.parse(permit.endsAt) + (Date.parse(order.newEndsAt) - Date.parse(previousEnd)),
    ).toISOString();
  }
  const stillOccupies = tx.query(`SELECT 1 FROM permits p WHERE p.id=$2 AND ${occupies}`, [tx.now, order.permitId]).length > 0;
  const used = occupiedCount(tx);

  if (permit.status === 'cancelled' || appliedEnd <= tx.now || (!stillOccupies && used >= limit)
    || (order.kind === 'initial' && tx.query(`SELECT 1 FROM permits WHERE id<>$1 AND plate=$2
      AND lower(email)=lower($3) AND status='active' AND ends_at>$4 LIMIT 1`,
    [order.permitId, permit.plate, permit.email, tx.now]).length > 0)) {
    tx.query(`UPDATE main.orders SET status='refund_due',stripe_payment_intent_id=$2,paid_at=$3 WHERE id=$1`,
      [orderId, paymentIntentId, tx.now]);
    return 'refund_due';
  }

  if (order.kind === 'initial') {
    tx.query("UPDATE main.permits SET status='active' WHERE id=$1", [order.permitId]);
  } else {
    tx.query("UPDATE main.permits SET status='active',ends_at=$2 WHERE id=$1", [order.permitId, appliedEnd]);
  }
  tx.query(`UPDATE main.orders SET status='paid',paid_at=$2,stripe_payment_intent_id=$3 WHERE id=$1`,
    [orderId, tx.now, paymentIntentId]);
  const kind = order.kind === 'initial' ? 'confirmation' : 'extension';
  tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
    VALUES ($1,$2,$3,$4,$5,$5,current_property()) ON CONFLICT(dedupe_key) DO NOTHING`,
  [crypto.randomUUID(), order.permitId, kind, `${kind}:${orderId}`, tx.now]);

  return order.kind === 'initial' ? 'activated' : 'extended';
}

export function voidOrder(tx: Tx, orderId: string): void {
  const [order] = tx.query<Pick<Order, 'permitId' | 'kind' | 'status'>>(
    'SELECT permit_id,kind,status FROM orders WHERE id=$1', [orderId]);
  if (!order) refuse('not_found');
  if (order.status !== 'pending') return;
  tx.query("UPDATE main.orders SET status='void' WHERE id=$1", [orderId]);
  if (order.kind === 'initial') {
    tx.query("UPDATE main.permits SET status='void' WHERE id=$1 AND status='pending'", [order.permitId]);
  }
}

