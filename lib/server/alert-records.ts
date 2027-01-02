import 'server-only';
import type { Tx } from '../sqlite';

export function failedRefundAlerts(tx: Tx, propertyId: number, slack: boolean, email: boolean) {
  return tx.query<{ id: string; orderId: string; stripeRefundId: string | null }>(`
    WITH channels(suffix,enabled) AS (VALUES ('',$2),(':email',$3))
    SELECT r.id,r.order_id,r.stripe_refund_id FROM main.refunds r
    JOIN channels c ON c.enabled
    LEFT JOIN main.incident_alert_limits l ON l.property_id=r.property_id AND l.kind='refund_failed'
      AND l.fingerprint='[' || r.property_id || ',"refund_failed","' || r.id || '"]' || c.suffix
    WHERE r.property_id=$1 AND r.status='failed' AND l.delivered_at IS NULL
    GROUP BY r.id,r.order_id,r.stripe_refund_id,r.created_at
    ORDER BY min(coalesce(l.last_posted_at,'1970-01-01T00:00:00.000Z')),r.created_at,r.id LIMIT 10`,
  [propertyId, slack, email]);
}

export function finishHeartbeat(tx: Tx): void {
  tx.query('UPDATE main.properties SET cron_finished_at=$1', [tx.now]);
}

export function heartbeatStale(tx: Tx, neverRunDefault: boolean): boolean {
  const [row] = tx.query<{ finishedAt: string | null }>('SELECT max(cron_finished_at) AS finished_at FROM main.properties');
  return row.finishedAt === null ? neverRunDefault : Date.parse(row.finishedAt) < Date.parse(tx.now) - 180_000;
}

export function refundAlertStatus(tx: Tx, propertyId: number, refundId: string) {
  return tx.query<{ status: string; amountCents: number }>(
    'SELECT status,amount_cents FROM main.refunds WHERE property_id=$1 AND id=$2', [propertyId, refundId])[0];
}

export function permitOrderAlertStatus(tx: Tx, propertyId: number, orderId: string | null, permitId: string | null) {
  return tx.query<{ permitStatus: string; orderStatus?: string; amountCents?: number }>(orderId ? `
    SELECT CASE WHEN p.status='active' AND p.ends_at<=$4 THEN 'expired' ELSE p.status END AS permit_status,
      o.status AS order_status,o.amount_cents FROM main.orders o
    JOIN main.permits p ON p.property_id=o.property_id AND p.id=o.permit_id
    WHERE o.property_id=$1 AND o.id=$2 AND ($3 IS NULL OR p.id=$3)` : `
    SELECT CASE WHEN p.status='active' AND p.ends_at<=$3 THEN 'expired' ELSE p.status END AS permit_status
    FROM main.permits p WHERE p.property_id=$1 AND p.id=$2`,
  orderId ? [propertyId, orderId, permitId, tx.now] : [propertyId, permitId, tx.now])[0];
}

export function claimAlertSlot(tx: Tx, propertyId: number, kind: string, fingerprint: string, durable: boolean):
  { suppressedCount?: number; retryAfterMs?: number } | undefined {
  const [row] = tx.query<{ lastPostedAt: string; suppressedCount: number; deliveredAt: string | null }>(`
    SELECT last_posted_at,suppressed_count,delivered_at FROM main.incident_alert_limits
    WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`, [propertyId, kind, fingerprint]);
  if (!row) {
    tx.query(`INSERT INTO main.incident_alert_limits(property_id,kind,fingerprint,last_posted_at)
      VALUES ($1,$2,$3,$4)`, [propertyId, kind, fingerprint, tx.now]);
    return durable ? {} : { suppressedCount: 0, retryAfterMs: 0 };
  }
  const elapsed = Date.parse(tx.now) - Date.parse(row.lastPostedAt);
  if (durable) {
    if (row.deliveredAt !== null || elapsed < 60_000) return;
    tx.query(`UPDATE main.incident_alert_limits SET last_posted_at=$4
      WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`, [propertyId, kind, fingerprint, tx.now]);
    return {};
  }
  const retryAfterMs = Math.max(0, Math.ceil(1_800_000 - elapsed));
  tx.query(`UPDATE main.incident_alert_limits SET last_posted_at=$4,suppressed_count=$5
    WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`,
  [propertyId, kind, fingerprint, retryAfterMs ? row.lastPostedAt : tx.now, retryAfterMs ? row.suppressedCount + 1 : 0]);
  return { suppressedCount: row.suppressedCount, retryAfterMs };
}

export function countSuppressedAlert(tx: Tx, propertyId: number, kind: string, fingerprint: string): void {
  tx.query(`UPDATE main.incident_alert_limits SET suppressed_count=suppressed_count+1
    WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`, [propertyId, kind, fingerprint]);
}

export function markAlertDelivered(tx: Tx, propertyId: number, kind: string, fingerprint: string): void {
  tx.query(`UPDATE main.incident_alert_limits SET delivered_at=$4
    WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`, [propertyId, kind, fingerprint, tx.now]);
}

export function releaseAlertSlot(tx: Tx, propertyId: number, kind: string, fingerprint: string, repeats: number): void {
  tx.query(`UPDATE main.incident_alert_limits SET last_posted_at=$4,suppressed_count=suppressed_count+$5
    WHERE property_id=$1 AND kind=$2 AND fingerprint=$3`,
  [propertyId, kind, fingerprint, '1970-01-01T00:00:00.000Z', repeats]);
}

export function propertyAlertName(tx: Tx, propertyId: number) {
  return tx.query<{ name: string }>('SELECT name FROM main.properties WHERE id=$1', [propertyId])[0];
}

export function stripeAlertAccount(tx: Tx, propertyId: number) {
  return tx.query<{ stripeAccountId: string | null; livemode: boolean }>(
    'SELECT stripe_account_id,livemode FROM main.stripe_accounts WHERE property_id=$1', [propertyId])[0];
}
