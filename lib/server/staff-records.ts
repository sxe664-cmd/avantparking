import 'server-only';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import type { Tx } from '@/lib/sqlite';
import type { Dashboard, ParkingMode, Permit, PermitListFilters, PermitListItem } from '@/lib/types';
import { normalizePlate } from '@/lib/validation';
import { occupiedCount, occupies } from './booking';
import { AppError } from './errors';
import { PERMIT_COLUMNS } from './permit-columns';

export function createStaffPermit(tx: Tx, v: {
  plate: string;
  make: string;
  email: string;
  mode: ParkingMode;
  source: 'manual' | 'complimentary';
  quantity: number;
  unitRateCents: number;
  startsAt: string;
  endsAt: string;
  amountCents: number;
  staffId: string;
}): string {
  const [settings] = tx.query<{
    capacity: number;
  }>('SELECT capacity FROM settings');
  if (!settings)
    throw new Error('Parking settings are missing.');
  if (!['manual', 'complimentary'].includes(v.source) || (v.source === 'complimentary' && v.amountCents !== 0))
    throw new AppError('settlement_mismatch', 'settlement_mismatch');
  if (occupiedCount(tx) >= settings.capacity)
    throw new AppError('capacity_full', 'capacity_full');
  const id = crypto.randomUUID();
  const orderId = crypto.randomUUID();
  tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_by,created_at,property_id)
  VALUES($1,$2,$3,$4,$5,$6,'active',$7,$8,$9,$10,$11,current_property())`, [id, crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase(), v.plate, v.make, v.email, v.mode, v.source, v.startsAt, v.endsAt, v.staffId, tx.now]);
  tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at,created_at,property_id)
  VALUES($1,$2,'initial','offline',$3,$4,$5,$6,$7,'paid',$8,$8,current_property())`, [orderId, id, v.quantity, v.mode, v.unitRateCents, v.amountCents, v.endsAt, tx.now]);
  tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
  VALUES($1,$2,'confirmation',$3,$4,$4,current_property()) ON CONFLICT(dedupe_key) DO NOTHING`, [crypto.randomUUID(), id, `confirmation:${orderId}`, tx.now]);
  tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id)
  VALUES($1,$2,$3,$4,$5,$6,current_property())`, [crypto.randomUUID(), id, v.staffId, `${v.source}_create`, JSON.stringify({ amount_cents: v.amountCents }), tx.now]);
  return id;
}

export function extendStaffPermit(tx: Tx, { permitId, newEndsAt, expectedEndsAt, amountCents, staffId, note }: {
  permitId: string;
  newEndsAt: string;
  expectedEndsAt: string;
  amountCents: number;
  staffId: string;
  note: string;
}): void {
  const [settings] = tx.query<{
    capacity: number;
    hourlyRateCents: number;
  }>('SELECT capacity,hourly_rate_cents FROM settings');
  if (!settings)
    throw new Error('Parking settings are missing.');
  const [p] = tx.query<Permit>('SELECT * FROM permits WHERE id=$1', [permitId]);
  if (!p)
    throw new AppError('not_found', 'not_found');
  if (p.status !== 'active' || newEndsAt <= p.endsAt || amountCents < 0)
    throw new AppError('not_extendable', 'not_extendable');
  if (p.endsAt !== expectedEndsAt)
    throw new AppError('stale_quote', 'stale_quote');
  if (!tx.query(`SELECT 1 FROM permits p WHERE p.id=$2 AND ${occupies}`, [tx.now, permitId]).length && occupiedCount(tx) >= settings.capacity)
    throw new AppError('capacity_full', 'capacity_full');
  tx.query('UPDATE main.permits SET ends_at=$2 WHERE id=$1', [permitId, newEndsAt]);
  const orderId = amountCents > 0 ? crypto.randomUUID() : null;
  if (orderId)
    tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,previous_ends_at,new_ends_at,status,paid_at,created_at,property_id)
  VALUES($1,$2,'extension','offline',$3,$4,$5,$6,$7,$8,'paid',$9,$9,current_property())`, [orderId, permitId, p.mode === 'hourly' ? Math.max(1, Math.ceil((Date.parse(newEndsAt) - Date.parse(p.endsAt)) / 60000)) : 1, p.mode, p.mode === 'hourly' ? settings.hourlyRateCents : amountCents, amountCents, p.endsAt, newEndsAt, tx.now]);
  tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
  VALUES($1,$2,'extension',$3,$4,$4,current_property()) ON CONFLICT(dedupe_key) DO NOTHING`, [crypto.randomUUID(), permitId, orderId ? `extension:${orderId}` : `extension:staff:${permitId}:${newEndsAt}`, tx.now]);
  tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id) VALUES($1,$2,$3,'staff_extension',$4,$5,current_property())`, [crypto.randomUUID(), permitId, staffId, JSON.stringify({ note, amount_cents: amountCents, previous_ends_at: p.endsAt, new_ends_at: newEndsAt }), tx.now]);
}

export function cancelPermit(tx: Tx, { permitId, reason, staffId }: {
  permitId: string;
  reason: string;
  staffId: string;
}): string[] {
  const [p] = tx.query<Pick<Permit, 'status'>>('SELECT status FROM permits WHERE id=$1', [permitId]);
  if (!p)
    throw new AppError('not_found', 'not_found');
  if (p.status !== 'cancelled') {
    tx.query("UPDATE main.permits SET status='cancelled',cancelled_at=$2,cancel_reason=$3 WHERE id=$1", [permitId, tx.now, reason]);
    tx.query("UPDATE main.orders SET status='void' WHERE permit_id=$1 AND status='pending' AND property_id=current_property()", [permitId]);
    tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id) VALUES($1,$2,$3,'cancel',$4,$5,current_property())`, [crypto.randomUUID(), permitId, staffId, JSON.stringify({ reason }), tx.now]);
  }
  return tx.query<{
    stripeSessionId: string;
  }>("SELECT stripe_session_id FROM orders WHERE permit_id=$1 AND status='void' AND stripe_session_id IS NOT NULL", [permitId]).map(o => o.stripeSessionId);
}

export function updateVehicle(tx: Tx, { permitId, plate, make, staffId }: {
  permitId: string;
  plate: string;
  make: string;
  staffId: string;
}): void {
  const [before] = tx.query<{
    plate: string;
    make: string;
  }>('SELECT plate,make FROM permits WHERE id=$1', [permitId]);
  if (!before)
    throw new AppError('not_found', 'not_found');
  const after = { plate: normalizePlate(plate), make };
  tx.query('UPDATE main.permits SET plate=$2,make=$3 WHERE id=$1', [permitId, after.plate, after.make]);
  tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id) VALUES($1,$2,$3,'vehicle_update',$4,$5,current_property())`, [crypto.randomUUID(), permitId, staffId, JSON.stringify({ before, after }), tx.now]);
}

export function dashboard(tx: Tx): Dashboard {
  const [settings] = tx.query<{
    capacity: number;
    timezone: string;
  }>('SELECT capacity,timezone FROM settings');
  if (!settings)
    throw new Error('Parking settings are missing.');
  const local = formatInTimeZone(tx.now, settings.timezone, 'yyyy-MM-dd');
  const [year, month, day] = local.split('-').map(Number);
  // shortcut: where clocks change at midnight (never in the US), that one day starts an hour early; fix when a lot opens there.
  const boundaries = [0, 6, 29].map(offset => fromZonedTime(new Date(Date.UTC(year, month - 1, day - offset)).toISOString().slice(0, 10) + 'T00:00:00', settings.timezone).toISOString());
  boundaries.push(fromZonedTime(local.slice(0, 7) + '-01T00:00:00', settings.timezone).toISOString());
  const [money] = tx.query<Pick<Dashboard, 'revenueTodayCents' | 'revenueWeekCents' | 'revenueThirtyDaysCents' | 'revenueMonthCents'>>(`WITH money AS (
  SELECT amount_cents AS cents,paid_at AS time FROM orders WHERE status='paid'
  UNION ALL SELECT -r.amount_cents,r.created_at FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.status='succeeded' AND o.status='paid'
  ) SELECT coalesce(sum(cents) FILTER(WHERE time >= $1),0) AS revenue_today_cents,
  coalesce(sum(cents) FILTER(WHERE time >= $2),0) AS revenue_week_cents,
  coalesce(sum(cents) FILTER(WHERE time >= $3),0) AS revenue_thirty_days_cents,
  coalesce(sum(cents) FILTER(WHERE time >= $4),0) AS revenue_month_cents FROM money`, boundaries);
  const activeCount = tx.query<{
    n: number;
  }>("SELECT count(*) AS n FROM permits WHERE status='active' AND ends_at>$1", [tx.now])[0].n;
  const occupied = occupiedCount(tx);
  return { ...money, capacity: settings.capacity, activeCount, held: occupied - activeCount, available: Math.max(0, settings.capacity - occupied) };
}

export function listPermits(tx: Tx, filters: PermitListFilters = {}): PermitListItem[] {
  const escape = (v: string) => v.replace(/[\\%_]/g, '\\$&');
  const q = filters.q?.trim() ?? '';
  return tx.query<PermitListItem>(`SELECT ${PERMIT_COLUMNS}, (SELECT coalesce(sum(max(o.amount_cents-(SELECT coalesce(sum(r.amount_cents),0)
  FROM refunds r WHERE r.order_id=o.id AND r.status<>'failed'),0)),0) FROM orders o WHERE o.permit_id=p.id AND o.status IN ('paid','refund_due')) AS refundable_cents
  FROM permits p WHERE ($1='' OR ($2<>'%%' AND plate LIKE $2 ESCAPE '\\') OR email LIKE $3 ESCAPE '\\' OR code LIKE $3 ESCAPE '\\')
  AND ($4='all' OR ($4='now' AND status='active' AND ends_at>$6 AND (ends_at>$5 OR NOT EXISTS (SELECT 1 FROM permits current WHERE current.plate=p.plate AND current.status='active' AND current.ends_at>$5)))
  OR ($4='expired' AND status='active' AND ends_at<=$5) OR ($4='active' AND status='active' AND ends_at>$5) OR ($4 NOT IN ('expired','active','now') AND status=$4))
  ORDER BY CASE WHEN $4 IN ('now','active') THEN ends_at END ASC,CASE WHEN $4 NOT IN ('now','active') THEN created_at END DESC,id`, [q, `%${escape(normalizePlate(q))}%`, `%${escape(q)}%`, filters.status ?? (q ? 'all' : 'now'), tx.now, new Date(Date.parse(tx.now) - 86400000).toISOString()]);
}

export function claimPayLink(tx: Tx, staffId: string): void {
  const since = new Date(Date.parse(tx.now) - 3600000).toISOString();
  if (tx.query<{
    n: number;
  }>("SELECT count(*) AS n FROM audit_events WHERE action='pay_link_sent' AND created_at>$1", [since])[0].n >= 30)
    throw new AppError('pay_link_rate_limited', 'pay_link_rate_limited');
  tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id) VALUES($1,NULL,$2,'pay_link_sent','{}',$3,current_property())`, [crypto.randomUUID(), staffId, tx.now]);
}
