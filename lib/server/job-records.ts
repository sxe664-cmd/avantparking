import 'server-only';
import type { Tx } from '../sqlite';
import type { Notification, Order, Settings } from '../types';
import { AppError } from './errors';

const minute = 60_000;
const offset = (now: string, minutes: number) => new Date(Date.parse(now) + minutes * minute).toISOString();

export function noticeKey(kind: Notification['kind'], permitId: string, endsAt: string): string {
  return `${kind}:${permitId}:${endsAt}`;
}

export function enqueueDueNotifications(tx: Tx): void {
  const [settings] = tx.query<Pick<Settings, 'notifyExpiring' | 'notifyExpired' | 'reminderMinutes'>>(
    'SELECT notify_expiring,notify_expired,reminder_minutes FROM settings');
  tx.query(`UPDATE main.orders SET status='void'
    WHERE property_id=current_property() AND status='pending' AND hold_expires_at<=$1`, [tx.now]);
  tx.query(`UPDATE main.permits AS p SET status='void'
    WHERE property_id=current_property() AND status='pending' AND NOT EXISTS (
      SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending' AND o.hold_expires_at>$1
    )`, [tx.now]);

  if (!settings) return;
  const windows = [
    { kind: 'expiring', enabled: settings.notifyExpiring, start: tx.now, end: offset(tx.now, settings.reminderMinutes) },
    { kind: 'expired', enabled: settings.notifyExpired, start: offset(tx.now, -24 * 60), end: tx.now },
  ] as const;
  for (const { kind, enabled, start, end } of windows) {
    if (!enabled) continue;
    const permits = tx.query<{ id: string; endsAt: string }>(`SELECT id,ends_at FROM permits
      WHERE status='active' AND ends_at>$1 AND ends_at<=$2`, [start, end]);
    for (const { id, endsAt } of permits) {
      tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
        VALUES ($1,$2,$3,$4,$5,$5,current_property()) ON CONFLICT(dedupe_key) DO NOTHING`,
      [crypto.randomUUID(), id, kind, noticeKey(kind, id, endsAt), tx.now]);
    }
  }
}

export function claimNotification(tx: Tx): Notification | undefined {
  const stale = offset(tx.now, -10);
  tx.query(`UPDATE main.notifications SET status='failed',locked_at=NULL
    WHERE property_id=current_property() AND attempts>=5
      AND (status='pending' OR (status='sending' AND locked_at<$1))`, [stale]);
  return tx.query<Notification>(`UPDATE main.notifications SET status='sending',attempts=attempts+1,locked_at=$1
    WHERE id=(SELECT id FROM notifications WHERE (status='pending' AND next_attempt_at<=$1)
      OR (status='sending' AND locked_at<$2)
      ORDER BY next_attempt_at,id LIMIT 1) RETURNING *`, [tx.now, stale])[0];
}

export function finishNotification(tx: Tx, { id, ok, error }: { id: string; ok: boolean; error: string | null }): void {
  const [job] = tx.query<Pick<Notification, 'status' | 'attempts'>>('SELECT status,attempts FROM notifications WHERE id=$1', [id]);
  if (!job) throw new AppError('not_found', 'not_found');
  if (job.status !== 'sending') return;

  const wait = [1, 5, 15][job.attempts - 1] ?? 60;
  const status = ok ? 'sent' : job.attempts >= 5 ? 'failed' : 'pending';
  tx.query(`UPDATE main.notifications SET status=$2,sent_at=$3,last_error=$4,locked_at=NULL,next_attempt_at=$5
    WHERE id=$1`, [id, status, ok ? tx.now : null, error, offset(tx.now, wait)]);
}

export function claimStripeCheckouts(tx: Tx): (Order & { stripeSessionId: string; lastStripeCheckAt: string })[] {
  const due = tx.query<{ id: string }>(`SELECT id FROM orders
    WHERE method='stripe' AND stripe_session_id IS NOT NULL
      AND status IN ('pending','void') AND stripe_session_closed_at IS NULL
      AND (coalesce(last_stripe_check_at,created_at)<$1
        OR (hold_expires_at<=$2 AND (last_stripe_check_at IS NULL OR last_stripe_check_at<hold_expires_at)))
    ORDER BY coalesce(last_stripe_check_at,created_at),id LIMIT 10`, [offset(tx.now, -2), tx.now]);
  return due.map(({ id }) => tx.query<Order & { stripeSessionId: string; lastStripeCheckAt: string }>(
    'UPDATE main.orders SET last_stripe_check_at=$2 WHERE id=$1 RETURNING *', [id, tx.now])[0]);
}

export function closeStripeCheckout(tx: Tx, orderId: string): void {
  tx.query(`UPDATE main.orders SET stripe_session_closed_at=$2
    WHERE id=$1 AND property_id=current_property()`, [orderId, tx.now]);
}

export function closeMissingStripeCheckout(tx: Tx, orderId: string): void {
  tx.query(`UPDATE main.orders SET stripe_session_closed_at=$2
    WHERE id=$1 AND property_id=current_property() AND created_at<$3`, [orderId, tx.now, offset(tx.now, -3 * 24 * 60)]);
}

export function saveStripeSession(tx: Tx, { orderId, sessionId }: { orderId: string; sessionId: string }): boolean {
  return tx.query(`UPDATE main.orders SET stripe_session_id=$2
    WHERE id=$1 AND property_id=current_property() AND status='pending' AND hold_expires_at>$3 RETURNING id`,
  [orderId, sessionId, tx.now]).length > 0;
}
