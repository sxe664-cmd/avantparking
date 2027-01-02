import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useTestProperty } from '../../lib/db';
import { transaction, transactionAcrossProperties as run } from '../../lib/sqlite';
import { claimAlertSlot, countSuppressedAlert, failedRefundAlerts, finishHeartbeat, heartbeatStale, markAlertDelivered, permitOrderAlertStatus, propertyAlertName, refundAlertStatus, releaseAlertSlot, stripeAlertAccount } from '../../lib/server/alert-records';
import { startDatabase } from './harness';

let db: ReturnType<typeof startDatabase>;
const now = '2027-01-02T12:00:00.000Z';
const shift = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const claim = (propertyId = 1, fingerprint = 'key', durable = false) => run(tx => claimAlertSlot(tx, propertyId, 'refund_failed', fingerprint, durable));
const limits = () => run(tx => tx.query('SELECT property_id,kind,fingerprint,last_posted_at,suppressed_count,delivered_at FROM main.incident_alert_limits ORDER BY property_id,fingerprint'));
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); db = startDatabase(); });
afterEach(() => { useTestProperty(undefined); db?.stop(); vi.useRealTimers(); });

function refund(id = 'refund', propertyId = 101, status = 'failed', createdAt = now) {
  run(tx => tx.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,created_at,property_id)
    VALUES ($1,$2,1200,$3,'Private refund reason',$4,$5)`, [id, `order-${propertyId}`, status, createdAt, propertyId]));
}

test('guest outcome reports a failed refund', () => {
  refund();
  expect(run(tx => refundAlertStatus(tx, 101, 'refund'))).toEqual({ status: 'failed', amountCents: 1200 });
});

test('guest outcome cannot read a paid order from another property', () => {
  expect(run(tx => permitOrderAlertStatus(tx, 1, 'order-101', null))).toBeUndefined();
  expect(run(tx => permitOrderAlertStatus(tx, 101, 'order-101', null))).toEqual({ permitStatus: 'active', orderStatus: 'paid', amountCents: 300 });
  expect(run(tx => permitOrderAlertStatus(tx, 101, 'order-101', 'permit-102'))).toBeUndefined();
  expect(run(tx => permitOrderAlertStatus(tx, 101, null, 'permit-101'))).toEqual({ permitStatus: 'active' });
  vi.setSystemTime(shift(20 * 60_000));
  expect(run(tx => permitOrderAlertStatus(tx, 101, null, 'permit-101'))).toEqual({ permitStatus: 'expired' });
});

test.each([false, true])('two concurrent skips are counted and the next alert resets the count (local cache=%s)', cached => {
  expect(claim()).toEqual({ suppressedCount: 0, retryAfterMs: 0 });
  for (let i = 0; i < 2; i++) {
    if (cached) run(tx => countSuppressedAlert(tx, 1, 'refund_failed', 'key'));
    else expect(claim()!.retryAfterMs).toBe(1_800_000);
  }
  expect(limits()).toEqual([expect.objectContaining({ suppressedCount: 2 })]);
  vi.setSystemTime(shift(31 * 60_000));
  expect(claim()).toEqual({ suppressedCount: 2, retryAfterMs: 0 });
  expect(limits()).toEqual([expect.objectContaining({ suppressedCount: 0 })]);
  vi.setSystemTime(shift(62 * 60_000));
  expect(claim()).toEqual({ suppressedCount: 0, retryAfterMs: 0 });
});

test('shared database limit admits only one concurrent alert and opens after thirty minutes', async () => {
  const signal = new SharedArrayBuffer(4);
  const workers = Array.from({ length: 2 }, () => new Worker(new URL('./alert-race-worker.ts', import.meta.url), {
    workerData: { file: db.file, signal, now },
    execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'],
  }));
  const results = await Promise.allSettled(workers.map(worker => new Promise<{ retryAfterMs: number }>((resolve, reject) => {
    let result: { retryAfterMs: number } | undefined;
    let failure: unknown;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => failure ? reject(failure) : code || !result ? reject(new Error(`worker exit ${code}`)) : resolve(result));
  })));
  const claims = results.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
  expect(claims.filter(result => result.retryAfterMs === 0)).toHaveLength(1);
  expect(claims.filter(result => result.retryAfterMs === 1_800_000)).toHaveLength(1);
  expect(limits()).toEqual([expect.objectContaining({ suppressedCount: 1 })]);
  vi.setSystemTime(shift(1_800_000));
  expect(claim()).toEqual({ suppressedCount: 1, retryAfterMs: 0 });
});

test.each([-1, 0, 1])('exact thirty-minute edge offset %s ms', offset => {
  claim();
  vi.setSystemTime(shift(1_800_000 + offset));
  expect(claim()).toEqual({ suppressedCount: 0, retryAfterMs: offset < 0 ? 1 : 0 });
  expect(limits()).toEqual([expect.objectContaining({ suppressedCount: offset < 0 ? 1 : 0 })]);
});

test('systemic failure ignores order IDs but separates provider codes', () => {
  expect(claim(1, 'scheduled_job_failed:api_key_expired')!.retryAfterMs).toBe(0);
  expect(claim(1, 'scheduled_job_failed:api_key_expired')!.retryAfterMs).toBe(1_800_000);
  expect(claim(1, 'scheduled_job_failed:rate_limit')!.retryAfterMs).toBe(0);
  expect(limits()).toHaveLength(2);
});

test.each([false, true])('failed Slack delivery releases DB claim and lets the next occurrence post (timeout=%s)', () => {
  claim();
  run(tx => countSuppressedAlert(tx, 1, 'refund_failed', 'key'));
  vi.setSystemTime(shift(1_800_000));
  const next = claim();
  run(tx => countSuppressedAlert(tx, 1, 'refund_failed', 'key'));
  run(tx => releaseAlertSlot(tx, 1, 'refund_failed', 'key', next!.suppressedCount!));
  expect(limits()).toEqual([expect.objectContaining({ lastPostedAt: '1970-01-01T00:00:00.000Z', suppressedCount: 2 })]);
  expect(claim()).toEqual({ suppressedCount: 2, retryAfterMs: 0 });
});

test('a job that has never finished gets five minutes after process start', () => {
  expect(run(tx => heartbeatStale(tx, false))).toBe(false);
  expect(run(tx => heartbeatStale(tx, true))).toBe(true);
});

test('a minute job stopped for over three minutes triggers one alert for all properties', () => {
  run(finishHeartbeat);
  vi.setSystemTime(shift(180_000));
  expect(run(tx => heartbeatStale(tx, true))).toBe(false);
  vi.setSystemTime(shift(180_001));
  expect(run(tx => heartbeatStale(tx, false))).toBe(true);
});

test('a property added since the last minute job does not trigger a missed alert', () => {
  run(finishHeartbeat);
  expect(run(tx => tx.query('SELECT cron_finished_at FROM main.properties'))).toEqual(Array(4).fill({ cronFinishedAt: now }));
  run(tx => tx.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (104,'new-hotel','New Hotel','America/Chicago',$1)", [tx.now]));
  expect(run(tx => heartbeatStale(tx, true))).toBe(false);
});

test('a delivered refund alert is not returned again and a failed delivery is', () => {
  refund();
  const key = '[101,"refund_failed","refund"]';
  expect(run(tx => failedRefundAlerts(tx, 101, true, false))).toEqual([{ id: 'refund', orderId: 'order-101', stripeRefundId: null }]);
  expect(claim(101, key, true)).toEqual({});
  expect(claim(101, key, true)).toBeUndefined();
  vi.setSystemTime(shift(59_999));
  expect(claim(101, key, true)).toBeUndefined();
  vi.setSystemTime(shift(60_000));
  expect(claim(101, key, true)).toEqual({});
  expect(run(tx => failedRefundAlerts(tx, 101, true, false))).toHaveLength(1);
  run(tx => markAlertDelivered(tx, 101, 'refund_failed', key));
  expect(claim(101, key, true)).toBeUndefined();
  expect(run(tx => failedRefundAlerts(tx, 101, true, false))).toEqual([]);
  expect(run(tx => failedRefundAlerts(tx, 101, true, true))).toHaveLength(1);
  expect(claim(101, `${key}:email`, true)).toEqual({});
  run(tx => markAlertDelivered(tx, 101, 'refund_failed', `${key}:email`));
  expect(run(tx => failedRefundAlerts(tx, 101, true, true))).toEqual([]);
  expect(run(tx => failedRefundAlerts(tx, 101, false, false))).toEqual([]);
});

test('refund retries order never-attempted first, then oldest attempt and creation, with a ten-row limit', () => {
  for (let i = 0; i < 12; i++) refund(`refund-${String(i).padStart(2, '0')}`, 101, 'failed', shift(i));
  refund('pending', 101, 'pending');
  refund('succeeded', 101, 'succeeded');
  claim(101, '[101,"refund_failed","refund-00"]', true);
  expect(run(tx => failedRefundAlerts(tx, 101, true, false)).map(row => row.id)).toEqual(Array.from({ length: 10 }, (_, i) => `refund-${String(i + 1).padStart(2, '0')}`));
  expect(run(tx => failedRefundAlerts(tx, 1, true, true))).toEqual([]);
});

test('properties never share a slot or a count', () => {
  claim(); claim();
  expect(claim(101)).toEqual({ suppressedCount: 0, retryAfterMs: 0 });
  run(tx => countSuppressedAlert(tx, 101, 'refund_failed', 'key'));
  run(tx => markAlertDelivered(tx, 101, 'refund_failed', 'key'));
  run(tx => releaseAlertSlot(tx, 101, 'refund_failed', 'key', 2));
  expect(limits()).toEqual([
    expect.objectContaining({ propertyId: 1, suppressedCount: 1, lastPostedAt: now, deliveredAt: null }),
    expect.objectContaining({ propertyId: 101, suppressedCount: 3, lastPostedAt: '1970-01-01T00:00:00.000Z', deliveredAt: now }),
  ]);
  refund('foreign', 102);
  expect(run(tx => refundAlertStatus(tx, 101, 'foreign'))).toBeUndefined();
  expect(run(tx => permitOrderAlertStatus(tx, 101, 'order-102', null))).toBeUndefined();
  expect(run(tx => permitOrderAlertStatus(tx, 101, null, 'permit-102'))).toBeUndefined();
});

test('property names and Stripe accounts expose only the alert columns', () => {
  run(tx => tx.query(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,updated_at)
    VALUES (101,'private ciphertext',0,'acct_test',$1)`, [tx.now]));
  expect(run(tx => propertyAlertName(tx, 101))).toEqual({ name: 'Other 101' });
  expect(run(tx => propertyAlertName(tx, 999))).toBeUndefined();
  expect(run(tx => stripeAlertAccount(tx, 101))).toEqual({ stripeAccountId: 'acct_test', livemode: false });
  expect(run(tx => stripeAlertAccount(tx, 1))).toBeUndefined();
});

test('property 101 cannot read or change property 1 through a scoped transaction', () => {
  claim();
  const before = limits();
  useTestProperty(101);
  expect(() => transaction(tx => refundAlertStatus(tx, 1, 'refund'))).toThrow();
  expect(() => transaction(tx => permitOrderAlertStatus(tx, 1, 'order', null))).toThrow();
  expect(() => transaction(tx => propertyAlertName(tx, 1))).toThrow();
  expect(() => transaction(tx => stripeAlertAccount(tx, 1))).toThrow();
  expect(() => transaction(tx => failedRefundAlerts(tx, 1, true, true))).toThrow();
  expect(() => transaction(tx => claimAlertSlot(tx, 1, 'refund_failed', 'key', false))).toThrow();
  expect(() => transaction(tx => countSuppressedAlert(tx, 1, 'refund_failed', 'key'))).toThrow();
  expect(() => transaction(tx => markAlertDelivered(tx, 1, 'refund_failed', 'key'))).toThrow();
  expect(() => transaction(tx => releaseAlertSlot(tx, 1, 'refund_failed', 'key', 1))).toThrow();
  expect(() => transaction(finishHeartbeat)).toThrow();
  expect(() => transaction(tx => heartbeatStale(tx, true))).toThrow();
  expect(limits()).toEqual(before);
});

test('a refund alert is silenced only by its own receipt, and the oldest refund goes first', () => {
  refund('a-newer', 101, 'failed', shift(1));
  refund('b-older');
  const key = '[101,"refund_failed","b-older"]';
  for (const [propertyId, kind] of [[1, 'refund_failed'], [101, 'scheduled_job_failed']] as const) {
    run(tx => { claimAlertSlot(tx, propertyId, kind, key, true); markAlertDelivered(tx, propertyId, kind, key); });
  }
  expect(run(tx => failedRefundAlerts(tx, 101, true, false)).map(row => row.id)).toEqual(['b-older', 'a-newer']);
});

test('a refund alert retries once a minute until delivered, then never again', () => {
  claim(1, 'key', true);
  vi.setSystemTime(shift(60_000));
  expect(claim(1, 'key', true)).toEqual({});
  vi.setSystemTime(shift(60_001));
  expect(claim(1, 'key', true)).toBeUndefined();
  run(tx => markAlertDelivered(tx, 1, 'refund_failed', 'key'));
  vi.setSystemTime(shift(3_600_000));
  expect(claim(1, 'key', true)).toBeUndefined();
});

test('repeats do not push the thirty minutes back', () => {
  claim();
  vi.setSystemTime(shift(1_799_999));
  expect(claim()).toEqual({ suppressedCount: 0, retryAfterMs: 1 });
  vi.setSystemTime(shift(1_800_000));
  expect(claim()).toEqual({ suppressedCount: 1, retryAfterMs: 0 });
});

test('one property behind the others does not make the job look stopped', () => {
  run(finishHeartbeat);
  run(tx => tx.query('UPDATE main.properties SET cron_finished_at=$1 WHERE id=101', [shift(-3_600_000)]));
  expect(run(tx => heartbeatStale(tx, true))).toBe(false);
});

test('an order alert calls a permit expired from the moment it ends', () => {
  const [{ endsAt }] = run(tx => tx.query<{ endsAt: string }>("SELECT ends_at FROM main.permits WHERE id='permit-101'"));
  vi.setSystemTime(endsAt);
  expect(run(tx => permitOrderAlertStatus(tx, 101, 'order-101', null))?.permitStatus).toBe('expired');
  vi.setSystemTime(Date.parse(endsAt) - 1);
  expect(run(tx => permitOrderAlertStatus(tx, 101, 'order-101', null))?.permitStatus).toBe('active');
});
