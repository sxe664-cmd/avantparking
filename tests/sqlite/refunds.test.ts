import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useTestProperty } from '../../lib/db';
import { settleOrder, voidOrder } from '../../lib/server/booking';
import { claimPendingRefunds, dueAutomaticRefunds, ensureAutoRefund, findStripeRefund, finishRefund, recordExternalRefund, requestRefund } from '../../lib/server/refund-records';
import { transaction, transactionAcrossProperties, type SqlValue } from '../../lib/sqlite';
import type { OrderStatus, Refund, RefundStatus } from '../../lib/types';
import { startDatabase } from './harness';

let db: ReturnType<typeof startDatabase>;
const now = '2026-12-21T19:00:00.000Z';
const staffId = 'user_desk';
const sql = <T>(statement: string, params?: SqlValue[]) => transaction(tx => tx.query<T>(statement, params));
const refunds = () => sql<Refund>('SELECT * FROM refunds ORDER BY stripe_refund_id,id');
const refunded = () => sql<{ total: number }>("SELECT coalesce(sum(amount_cents),0) AS total FROM refunds WHERE status='succeeded'")[0].total;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  db = startDatabase();
  useTestProperty(1);
  sql('INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,current_property())', [staffId, 'desk@example.com']);
});
afterEach(() => {
  vi.useRealTimers();
  useTestProperty(undefined);
  db?.stop();
});

function order(id = 'order', status: OrderStatus = 'paid', amount = 300, method: 'stripe' | 'offline' = 'stripe') {
  transaction(tx => {
    const end = '2026-12-21T20:00:00.000Z';
    const permitId = `permit-${id}`;
    tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id)
      VALUES ($1,$1,'ABC123','Ford','guest@example.com','hourly','active','manual',$2,$3,$2,current_property())`, [permitId, tx.now, end]);
    tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,
      status,paid_at,created_at,stripe_payment_intent_id,terms_version,terms_accepted_at,property_id)
      VALUES ($1,$2,'initial',$3,1,'hourly',$4,$4,$5,$6,$7,$8,$9,'2026-12-21',$8,current_property())`,
    [id, permitId, method, amount, end, status, status === 'paid' || status === 'refund_due' ? tx.now : null, tx.now, method === 'stripe' ? `pi_${id}` : null]);
  });
  return id;
}

const request = (orderId: string, amountCents: number, actor: string | null = null) =>
  transaction(tx => requestRefund(tx, { orderId, amountCents, reason: 'Desk correction', staffId: actor }));
const finish = (refundId: string, status: RefundStatus, stripeRefundId: string | null) =>
  transaction(tx => finishRefund(tx, { refundId, status, stripeRefundId }));
const automatic = (orderId: string) => transaction(tx => ensureAutoRefund(tx, orderId));
const external = (stripeRefundId: string, status: RefundStatus, paymentIntentId = 'pi_order', createdAt: string | null = null) =>
  transaction(tx => recordExternalRefund(tx, { paymentIntentId, stripeRefundId, amountCents: 100, status, createdAt }));
const lookup = (stripeRefundId: string, localRefundId: string | null, amountCents = 100, paymentIntentId = 'pi_order') =>
  transaction(tx => findStripeRefund(tx, { stripeRefundId, localRefundId, amountCents, paymentIntentId }));

async function race(kind: 'request' | 'finish' | 'claim' | 'external', id: string, amountCents = 300) {
  const signal = new SharedArrayBuffer(4);
  const results = await Promise.allSettled(Array.from({ length: 2 }, () => new Promise<string[]>((resolve, reject) => {
    const worker = new Worker(new URL('./refund-race-worker.ts', import.meta.url), {
      workerData: { file: db.file, signal, kind, id, amountCents, now },
      execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'],
    });
    let result: string[] | undefined;
    let failure: unknown;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      if (failure) reject(failure);
      else if (code || !result) reject(new Error(`worker exit ${code}`));
      else resolve(result);
    });
  })));
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

test('refund reservation serializes concurrent requests and failed refunds release allowance', async () => {
  const orderId = order();
  const results = (await race('request', orderId, 200)).flat();
  const [first] = refunds();
  expect(results.sort()).toEqual([first.id, 'over_refund'].sort());
  expect(first).toMatchObject({ amountCents: 200, status: 'pending' });
  expect(finish(first.id, 'failed', null)?.status).toBe('failed');
  const retry = request(orderId, 200);
  expect(finish(retry, 'succeeded', 're_test')?.status).toBe('succeeded');
  expect(() => request(orderId, 101)).toThrow('over_refund');
});

test('two connections refunding the full amount have one winner', async () => {
  const results = (await race('request', order())).flat();
  expect(refunds()).toHaveLength(1);
  expect(results.sort()).toEqual([refunds()[0].id, 'over_refund'].sort());
});

test('two connections finishing the same refund change it once', async () => {
  const id = request(order(), 300);
  expect((await race('finish', id)).flat()).toEqual([id]);
  expect(refunds()).toMatchObject([{ id, status: 'succeeded', stripeRefundId: 're_race' }]);
});

test('automatically refunds the remainder after a staff partial refund wins the race', () => {
  const orderId = order('order', 'refund_due');
  finish(request(orderId, 100, staffId), 'succeeded', 're_staff_partial');
  expect(automatic(orderId)).toMatchObject({ amountCents: 200, status: 'pending', staffId: null });
  expect(refunds().filter(row => row.status !== 'failed').reduce((sum, row) => sum + row.amountCents, 0)).toBe(300);
});

test('does not reserve another refund when succeeded and pending amounts cover the payment', () => {
  const orderId = order('order', 'refund_due');
  finish(request(orderId, 100, staffId), 'succeeded', 're_staff_partial');
  const reserved = automatic(orderId)!;
  expect(automatic(orderId)).toEqual(reserved);
  finish(reserved.id, 'pending', 're_auto_pending');
  expect(automatic(orderId)).toBeUndefined();
  expect(refunds()).toHaveLength(2);
});

test('refund bound prevents overspending and vehicle correction has before/after audit', () => {
  const id = order('order', 'paid', 1000, 'offline');
  finish(request(id, 800, staffId), 'succeeded', null);
  for (const amount of [201, 0, -1]) {
    expect(() => request(id, amount, staffId)).toThrow(expect.objectContaining({ code: 'over_refund' }));
  }
  expect(finish(request(id, 200, staffId), 'succeeded', null)).toMatchObject({ amountCents: 200 });
  expect(refunded()).toBe(1000);
});

test('failed offline refund completion leaves no reservation and the full amount refundable', () => {
  const orderId = order('order', 'paid', 1000, 'offline');
  transactionAcrossProperties(tx => tx.query(`CREATE TEMP TRIGGER test_refund_finish BEFORE UPDATE ON main.refunds
    WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'test_refund_finish'); END`));
  const refund = () => transaction(tx => {
    const refundId = requestRefund(tx, { orderId, amountCents: 1000, reason: 'Return payment', staffId });
    return finishRefund(tx, { refundId, status: 'succeeded', stripeRefundId: null });
  });
  try {
    expect(refund).toThrow('test_refund_finish');
    expect(refunds()).toEqual([]);
    expect(sql('SELECT * FROM audit_events')).toEqual([]);
  } finally {
    transactionAcrossProperties(tx => tx.query('DROP TRIGGER test_refund_finish'));
  }
  expect(refund()).toMatchObject({ amountCents: 1000, status: 'succeeded' });
});

test.each(['pending', 'void'] as const)('refuses a refund on a %s order', status => {
  const id = order('order', status);
  expect(() => request(id, 100)).toThrow('over_refund');
  expect(refunds()).toEqual([]);
});

test('writes the refund audit event with the actor, permit, and reservation details', () => {
  const orderId = order();
  const id = request(orderId, 100, staffId);
  const systemId = request(orderId, 100);
  expect(sql('SELECT permit_id,actor,action,details,created_at,property_id FROM audit_events ORDER BY actor')).toEqual(
    [[systemId, 'system'], [id, staffId]].map(([refundId, actor]) => ({
      permitId: 'permit-order', actor, action: 'refund', details: { refund_id: refundId, amount_cents: 100, reason: 'Desk correction' },
      createdAt: now, propertyId: 1,
    })),
  );
});

test('reconciles a failed refund event before the create response saves the Stripe ID', () => {
  const id = request(order(), 300);
  expect(lookup('re_failed', id, 299)).toBeUndefined();
  expect(lookup('re_failed', id, 300, 'pi_wrong')).toBeUndefined();
  expect(lookup('re_failed', id, 300)).toBe(id);
  expect(finish(id, 'pending', 're_failed')).toMatchObject({ status: 'pending', stripeRefundId: 're_failed' });
  expect(refunded()).toBe(0);
  expect(lookup('re_failed', null)).toBe(id);
  expect(finish(id, 'failed', 're_failed')?.status).toBe('failed');
  expect(finish(id, 'failed', 're_failed')).toBeUndefined();
  expect(finish(id, 'succeeded', 're_failed')).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status: 'failed', stripeRefundId: 're_failed' }]);
  expect(refunded()).toBe(0);
});

test.each(['succeeded', 'pending'] as const)('returns the stored provider ID for a %s staff card refund', status => {
  const id = request(order(), 300, staffId);
  expect(finish(id, status, 're_staff')).toMatchObject({ status, stripeRefundId: 're_staff' });
  expect(refunds()).toMatchObject([{ id, status, stripeRefundId: 're_staff' }]);
  expect(finish(id, 'failed', 're_different')).toBeUndefined();
  expect(finish(id, 'failed', null)).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status, stripeRefundId: 're_staff' }]);
});

test('records Dashboard refunds once across created updated failed and stale events', () => {
  const orderId = order();
  expect(external('re_dashboard', 'pending')?.status).toBe('pending');
  expect(external('re_dashboard', 'succeeded')?.status).toBe('succeeded');
  expect(external('re_dashboard', 'succeeded')).toBeUndefined();
  expect(external('re_dashboard', 'pending')).toBeUndefined();
  expect(external('re_dashboard_failed', 'failed')?.status).toBe('failed');
  expect(external('re_dashboard_failed', 'failed')).toBeUndefined();
  expect(refunded()).toBe(100);
  expect(refunds()).toMatchObject([
    { amountCents: 100, status: 'succeeded', reason: 'Refunded in Stripe', staffId: null },
    { amountCents: 100, status: 'failed', reason: 'Refunded in Stripe', staffId: null },
  ]);
  expect(() => request(orderId, 201, staffId)).toThrow('over_refund');
});

test('concurrent Dashboard refund deliveries record one refund', async () => {
  const results = (await race('external', order(), 100)).flat();
  expect(refunded()).toBe(100);
  expect(refunds()).toHaveLength(1);
  expect(results).toEqual([refunds()[0].id]);
});

test('defers unidentified legacy submissions instead of recording a duplicate Dashboard refund', () => {
  const id = request(order(), 100);
  sql("UPDATE main.refunds SET stripe_idempotency_key='legacy-key' WHERE id=$1", [id]);
  expect(external('re_legacy', 'succeeded')).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status: 'pending', stripeRefundId: null, stripeIdempotencyKey: 'legacy-key' }]);
  finish(id, 'pending', 're_legacy');
  expect(external('re_dashboard', 'succeeded')?.status).toBe('succeeded');
});

test('notices a refund that bounced weeks later even though its notice was lost', () => {
  order();
  const created = '2026-11-21T19:00:00.000Z';
  const row = external('re_bounced', 'succeeded', 'pi_order', created)!;
  expect(refunded()).toBe(100);
  expect(external('re_bounced', 'failed')).toMatchObject({ id: row.id, status: 'failed', createdAt: created });
  expect(external('re_bounced', 'failed')).toBeUndefined();
  expect(external('re_bounced', 'succeeded')).toBeUndefined();
  expect(refunded()).toBe(0);
  expect(refunds()).toHaveLength(1);
});

test('dates a Stripe refund by when Stripe made it, not when the app noticed', () => {
  order();
  const created = '2026-12-19T19:00:00.000Z';
  external('re_old', 'succeeded', 'pi_order', created);
  expect(refunds()).toMatchObject([{ createdAt: created }]);
});

test('an external refund for an unknown payment does nothing', () => {
  order();
  expect(external('re_unknown', 'succeeded', 'pi_missing')).toBeUndefined();
  expect(refunds()).toEqual([]);
  expect(sql('SELECT * FROM audit_events')).toEqual([]);
});

test('three failed automatic refunds stop a fourth', () => {
  const orderId = order('order', 'refund_due');
  external('re_external', 'failed');
  const ids = new Set<string>();
  for (let count = 0; count < 3; count++) {
    expect(transaction(dueAutomaticRefunds)).toEqual([{ id: orderId, paymentIntent: 'pi_order' }]);
    const row = automatic(orderId)!;
    expect(row).toMatchObject({ status: 'pending', amountCents: 300, stripeIdempotencyKey: null });
    ids.add(row.id);
    expect(transaction(dueAutomaticRefunds)).toEqual([]);
    finish(row.id, 'failed', null);
  }
  expect(ids.size).toBe(3);
  expect(automatic(orderId)).toBeUndefined();
  expect(transaction(dueAutomaticRefunds)).toEqual([]);
  expect(refunds()).toHaveLength(4);
});

test('claims only after two minutes, to the millisecond, using the last check when present', () => {
  const id = request(order(), 100);
  const at = (ms: number) => vi.setSystemTime(Date.parse(now) + ms);
  at(119_999);
  expect(transaction(claimPendingRefunds)).toEqual([]);
  at(120_000);
  expect(transaction(claimPendingRefunds)).toEqual([]);
  at(120_001);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id, lastStripeCheckAt: new Date().toISOString(), paymentIntent: 'pi_order' }]);
  at(240_001);
  expect(transaction(claimPendingRefunds)).toEqual([]);
  at(240_002);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id }]);
});

test('two connections claiming pending refunds never claim the same row', async () => {
  const orderId = order('order', 'paid', 1200);
  const ids = Array.from({ length: 12 }, () => request(orderId, 100)).sort();
  sql("UPDATE main.refunds SET created_at='2000-01-01T00:00:00.000Z' WHERE property_id=current_property()");
  const results = await race('claim', orderId);
  expect(results.find(batch => batch.length === 10)).toEqual(ids.slice(0, 10));
  expect(results.find(batch => batch.length === 2)).toEqual(ids.slice(10));
  expect(transaction(claimPendingRefunds)).toEqual([]);
});

test('property 101 cannot read or change property 1 refund records', () => {
  const orderId = order('order', 'refund_due');
  const id = request(orderId, 100);
  const known = external('re_known', 'succeeded')!;
  const due = order('due', 'refund_due');
  sql("UPDATE main.refunds SET created_at='2026-12-21T18:00:00.000Z' WHERE id=$1", [id]);
  const before = refunds();
  const audit = sql('SELECT * FROM audit_events');
  useTestProperty(101);
  try {
    expect(() => request(orderId, 100)).toThrow('not_found');
    expect(() => automatic(orderId)).toThrow('not_found');
    expect(() => finish(id, 'succeeded', 're_stolen')).toThrow('not_found');
    expect(lookup('re_missing', id)).toBeUndefined();
    expect(lookup('re_known', null)).toBeUndefined();
    expect(external('re_new', 'succeeded')).toBeUndefined();
    expect(external(known.stripeRefundId!, 'failed')).toBeUndefined();
    expect(transaction(claimPendingRefunds)).toEqual([]);
    expect(transaction(dueAutomaticRefunds)).toEqual([]);
    expect(refunds()).toEqual([]);
    expect(sql('SELECT * FROM audit_events')).toEqual([]);
  } finally {
    useTestProperty(1);
  }
  expect(refunds()).toEqual(before);
  expect(sql('SELECT * FROM audit_events')).toEqual(audit);
  expect(transaction(dueAutomaticRefunds)).toEqual([{ id: due, paymentIntent: 'pi_due' }]);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id }]);
});

test('refunds a late payment exactly once after replaying an interrupted settlement with a full lot', () => {
  const id = order('order', 'pending');
  sql("UPDATE main.orders SET stripe_session_id='cs_order' WHERE id=$1", [id]);
  sql("UPDATE main.permits SET status='pending' WHERE id='permit-order' AND property_id=current_property()");
  sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()');
  transaction(tx => voidOrder(tx, id));
  order('blocker');
  const settle = () => transaction(tx => settleOrder(tx, {
    orderId: id, sessionId: 'cs_order', paymentIntentId: 'pi_order', amountCents: 300,
  }));
  expect(settle()).toBe('refund_due');
  expect(refunds()).toEqual([]);
  expect(settle()).toBe('refund_due');
  const reservation = automatic(id)!;
  expect(automatic(id)).toEqual(reservation);
  finish(reservation.id, 'pending', 're_synthetic');
  expect(refunds()).toMatchObject([{ id: reservation.id, amountCents: 300, status: 'pending', stripeRefundId: 're_synthetic', staffId: null }]);
  expect(refunded()).toBe(0);
  expect(automatic(id)).toBeUndefined();
  expect(finish(reservation.id, 'succeeded', 're_synthetic')?.status).toBe('succeeded');
  expect(finish(reservation.id, 'succeeded', 're_synthetic')).toBeUndefined();
  expect(finish(reservation.id, 'pending', 're_synthetic')).toBeUndefined();
  expect(refunded()).toBe(300);
  expect(automatic(id)).toBeUndefined();
  expect(refunds()).toHaveLength(1);
  expect(settle()).toBe('refund_due');
  expect(sql("SELECT status FROM permits WHERE id='permit-order'")).toEqual([{ status: 'void' }]);
  expect(sql("SELECT * FROM notifications WHERE permit_id='permit-order'")).toEqual([]);
});

test('recovers a staff reservation interrupted before calling Stripe exactly once', () => {
  const id = request(order(), 300, staffId);
  vi.setSystemTime(Date.parse(now) + 180_000);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id, amountCents: 300, paymentIntent: 'pi_order', staffId }]);
  expect(transaction(claimPendingRefunds)).toEqual([]);
  finish(id, 'succeeded', 're_staff');
  vi.setSystemTime(Date.parse(now) + 360_000);
  expect(transaction(claimPendingRefunds)).toEqual([]);
  expect(refunded()).toBe(300);
  expect(refunds()).toMatchObject([{ id, status: 'succeeded' }]);
});

test('finds a refund by metadata after a lost response even after the idempotency window', () => {
  const id = request(order(), 300, staffId);
  expect(refunds()).toMatchObject([{ id, status: 'pending', stripeRefundId: null }]);
  expect(refunded()).toBe(0);
  vi.setSystemTime(Date.parse(now) + 25 * 3_600_000);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id, paymentIntent: 'pi_order' }]);
  expect(lookup('re_recovered', id, 300)).toBe(id);
  expect(finish(id, 'succeeded', 're_recovered')?.status).toBe('succeeded');
  expect(transaction(claimPendingRefunds)).toEqual([]);
  expect(lookup('re_recovered', null)).toBe(id);
  expect(refunded()).toBe(300);
  expect(refunds()).toMatchObject([{ id, status: 'succeeded', stripeRefundId: 're_recovered' }]);
});

test.each(['succeeded', 'failed'] as const)('retries an automatic refund with a fresh key when the retry status is %s', retryStatus => {
  const orderId = order('order', 'refund_due');
  const first = automatic(orderId)!;
  finish(first.id, 'pending', 're_first');
  if (retryStatus === 'succeeded') {
    vi.setSystemTime(Date.parse(now) + 180_000);
    expect(transaction(claimPendingRefunds)).toMatchObject([{ id: first.id, status: 'pending', stripeRefundId: 're_first' }]);
  }
  finish(first.id, 'failed', 're_first');
  expect(refunded()).toBe(0);
  const count = retryStatus === 'succeeded' ? 1 : 2;
  for (let attempt = 0; attempt < count; attempt++) {
    expect(transaction(dueAutomaticRefunds)).toEqual([{ id: orderId, paymentIntent: 'pi_order' }]);
    const next = automatic(orderId)!;
    expect(next).toMatchObject({ status: 'pending', stripeIdempotencyKey: null });
    finish(next.id, retryStatus, `re_retry_${attempt}`);
  }
  expect(transaction(dueAutomaticRefunds)).toEqual([]);
  expect(automatic(orderId)).toBeUndefined();
  expect(refunds().map(row => row.status)).toEqual(['failed', ...Array<RefundStatus>(count).fill(retryStatus)]);
  expect(new Set(refunds().map(row => row.id)).size).toBe(count + 1);
  expect(refunded()).toBe(retryStatus === 'succeeded' ? 300 : 0);
});

test('cron refunds a cancelled paid checkout without webhook or return exactly once', () => {
  const id = order('order', 'refund_due');
  sql("UPDATE main.permits SET status='cancelled' WHERE id=$1", ['permit-order']);
  expect(transaction(dueAutomaticRefunds)).toEqual([{ id, paymentIntent: 'pi_order' }]);
  const row = automatic(id)!;
  expect(automatic(id)).toEqual(row);
  finish(row.id, 'succeeded', 're_cancelled');
  expect(transaction(dueAutomaticRefunds)).toEqual([]);
  expect(automatic(id)).toBeUndefined();
  expect(refunds()).toHaveLength(1);
  expect(refunded()).toBe(300);
  expect(sql('SELECT p.status AS permit_status,o.status AS order_status FROM permits p JOIN orders o ON o.permit_id=p.id'))
    .toEqual([{ permitStatus: 'cancelled', orderStatus: 'refund_due' }]);
});

test('cron discovers Dashboard refunds without webhooks and ignores unrelated or in-flight app refunds', () => {
  const orderId = order();
  const id = request(orderId, 100, staffId);
  expect(external('re_dashboard_lost', 'succeeded')?.status).toBe('succeeded');
  expect(lookup('re_app_inflight', id)).toBe(id);
  finish(id, 'succeeded', 're_app_inflight');
  expect(external('re_other_account', 'succeeded', 'pi_other')).toBeUndefined();
  expect(lookup('re_unknown_app', 'unknown')).toBeUndefined();
  expect(refunded()).toBe(200);
  expect(refunds()).toMatchObject([
    { amountCents: 100, status: 'succeeded', stripeRefundId: 're_app_inflight' },
    { amountCents: 100, status: 'succeeded', stripeRefundId: 're_dashboard_lost' },
  ]);
  expect(() => request(orderId, 101, staffId)).toThrow('over_refund');
});

test('alerts once for each Stripe refund creation refused with HTTP 400', () => {
  const orderId = order();
  const ids = Array.from({ length: 2 }, () => request(orderId, 100, staffId));
  for (const id of ids) {
    expect(finish(id, 'failed', null)).toMatchObject({ id, status: 'failed', stripeRefundId: null });
    expect(finish(id, 'failed', null)).toBeUndefined();
  }
  expect(refunds()).toHaveLength(2);
  expect(refunds().map(row => row.id).sort()).toEqual(ids.sort());
});

test.each(['pending', 'succeeded', 'failed'] as const)('alerts once when an app refund created as %s fails', initialStatus => {
  const orderId = order();
  const id = request(orderId, 100, staffId);
  expect(finish(id, initialStatus, 're_staff')?.status).toBe(initialStatus);
  if (initialStatus !== 'failed') expect(finish(id, 'failed', 're_staff')?.status).toBe('failed');
  expect(finish(id, 'failed', 're_staff')).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status: 'failed', stripeRefundId: 're_staff' }]);
  expect(finish(request(orderId, 100, staffId), 'succeeded', 're_replacement')?.status).toBe('succeeded');
});

test('due automatic refunds are ordered by paid-at then ID, and limited to ten Stripe orders', () => {
  order('a-offline', 'refund_due', 300, 'offline');
  sql("UPDATE main.orders SET stripe_payment_intent_id='pi_offline' WHERE id='a-offline'");
  order('a-paid');
  order('a-no-intent', 'refund_due');
  sql("UPDATE main.orders SET stripe_payment_intent_id=NULL WHERE id='a-no-intent'");
  const ids = Array.from({ length: 11 }, (_, index) => order(`due-${String(index).padStart(2, '0')}`, 'refund_due'));
  sql("UPDATE main.orders SET paid_at='2026-12-21T18:00:00.000Z' WHERE id=$1", [ids[10]]);
  sql('UPDATE main.orders SET paid_at=NULL WHERE id=$1', [ids[0]]);
  expect(transaction(dueAutomaticRefunds)).toEqual([ids[10], ...ids.slice(1, 10)].map(id => ({ id, paymentIntent: `pi_${id}` })));
});

test('prefers a stored Stripe refund ID over matching metadata on another reservation', () => {
  const orderId = order();
  const stored = request(orderId, 100);
  const other = request(orderId, 100);
  finish(stored, 'pending', 're_linked');
  expect(lookup('re_linked', other)).toBe(stored);
  expect(lookup('re_another', stored)).toBeUndefined();
});

test('resumes an unlinked automatic reservation with its saved idempotency key', () => {
  const orderId = order('order', 'refund_due');
  const original = automatic(orderId)!;
  sql("UPDATE main.refunds SET stripe_idempotency_key='legacy-auto' WHERE id=$1", [original.id]);
  expect(automatic(orderId)).toMatchObject({ id: original.id, stripeIdempotencyKey: 'legacy-auto' });
  expect(refunds()).toHaveLength(1);
});

test('does not claim offline refunds, Stripe refunds without a payment intent, or terminal refunds', () => {
  request(order('offline', 'paid', 300, 'offline'), 100);
  sql("UPDATE main.orders SET stripe_payment_intent_id='pi_offline' WHERE id='offline'");
  const missing = order('no-intent');
  sql('UPDATE main.orders SET stripe_payment_intent_id=NULL WHERE id=$1', [missing]);
  request(missing, 100);
  const id = order();
  finish(request(id, 100), 'succeeded', 're_paid');
  finish(request(id, 100), 'failed', null);
  const eligible = request(id, 100);
  vi.setSystemTime(Date.parse(now) + 180_000);
  expect(transaction(claimPendingRefunds)).toMatchObject([{ id: eligible, paymentIntent: 'pi_order' }]);
});

test('an automatic refund needs a late payment and never takes over another pending refund', () => {
  expect(() => automatic(order())).toThrow('settlement_mismatch');
  const staffed = order('staffed', 'refund_due');
  request(staffed, 100, staffId);
  expect(automatic(staffed)).toBeUndefined();
  const other = order('other', 'refund_due');
  request(other, 100);
  expect(automatic(other)).toBeUndefined();
  expect(refunds()).toHaveLength(2);
});

test('failed staff refunds never use up the automatic attempts, whatever their reason', () => {
  const orderId = order('order', 'refund_due');
  for (let count = 0; count < 3; count++) {
    const id = transaction(tx => requestRefund(tx, { orderId, amountCents: 100, reason: 'Late payment could not be applied', staffId }));
    finish(id, 'failed', null);
  }
  expect(transaction(dueAutomaticRefunds)).toEqual([{ id: orderId, paymentIntent: 'pi_order' }]);
  expect(automatic(orderId)).toMatchObject({ amountCents: 300, status: 'pending' });
});

test('a finished desk refund with no Stripe ID cannot fail later', () => {
  const id = request(order('order', 'paid', 300, 'offline'), 100, staffId);
  finish(id, 'succeeded', null);
  expect(finish(id, 'failed', null)).toBeUndefined();
  expect(finish(id, 'failed', 're_late')).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status: 'succeeded', stripeRefundId: null }]);
});

test('a finished legacy refund no longer blocks Dashboard refunds, which default to the time they are noticed', () => {
  const id = request(order(), 100);
  sql("UPDATE main.refunds SET stripe_idempotency_key='legacy-key' WHERE id=$1", [id]);
  finish(id, 'failed', null);
  expect(external('re_dashboard', 'succeeded')).toMatchObject({ status: 'succeeded', createdAt: now });
});

test('refuses unknown statuses and amounts, and ignores Stripe refunds for desk payments', () => {
  const id = request(order(), 100);
  expect(() => finish(id, 'lost' as RefundStatus, null)).toThrow(expect.objectContaining({ code: 'settlement_mismatch' }));
  expect(() => external('re_bad', 'lost' as RefundStatus)).toThrow(expect.objectContaining({ code: 'settlement_mismatch' }));
  for (const amountCents of [0, -1]) {
    expect(() => transaction(tx => recordExternalRefund(tx, { paymentIntentId: 'pi_order', stripeRefundId: 're_bad', amountCents, status: 'succeeded', createdAt: null })))
      .toThrow(expect.objectContaining({ code: 'settlement_mismatch' }));
  }
  order('offline', 'paid', 300, 'offline');
  sql("UPDATE main.orders SET stripe_payment_intent_id='pi_offline' WHERE id='offline'");
  expect(external('re_offline', 'succeeded', 'pi_offline')).toBeUndefined();
  expect(refunds()).toMatchObject([{ id, status: 'pending' }]);
});

test('claims the refunds that have waited longest first', () => {
  const orderId = order('order', 'paid', 300);
  const ids = Array.from({ length: 3 }, () => request(orderId, 100)).sort();
  ids.forEach((id, index) => sql('UPDATE main.refunds SET last_stripe_check_at=$2 WHERE id=$1', [id, `2026-12-21T18:0${3 - index}:00.000Z`]));
  expect(transaction(claimPendingRefunds).map(row => row.id)).toEqual([...ids].reverse());
});
