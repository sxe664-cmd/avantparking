import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useTestProperty } from '../../lib/db';
import { reserveExtension, reserveGuestPermit, settleOrder, voidOrder } from '../../lib/server/booking';
import {
  claimNotification, claimStripeCheckouts, closeMissingStripeCheckout, closeStripeCheckout,
  enqueueDueNotifications, finishNotification, noticeKey, saveStripeSession,
} from '../../lib/server/job-records';
import { transaction, type SqlValue } from '../../lib/sqlite';
import type { Notification, Order, Permit } from '../../lib/types';
import { startDatabase } from './harness';

const now = '2026-12-30T18:00:00.000Z';
const minute = 60_000;
const day = 24 * 60 * minute;
const shift = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const clock = (ms: number) => vi.setSystemTime(shift(ms));
const sql = <T>(statement: string, params?: SqlValue[]) => transaction(tx => tx.query<T>(statement, params));
const orders = () => sql<Order & { lastStripeCheckAt: string | null }>('SELECT * FROM orders ORDER BY id');
const permits = () => sql<Permit>('SELECT * FROM permits ORDER BY id');
const notices = () => sql<Notification>('SELECT * FROM notifications ORDER BY id');
const enqueue = () => transaction(enqueueDueNotifications);
const claim = () => transaction(claimNotification);
const claimCheckouts = () => transaction(claimStripeCheckouts);
const finish = (id: string, ok: boolean, error: string | null = null) =>
  transaction(tx => finishNotification(tx, { id, ok, error }));
const save = (orderId: string, sessionId: string) => transaction(tx => saveStripeSession(tx, { orderId, sessionId }));
const close = (orderId: string) => transaction(tx => closeStripeCheckout(tx, orderId));
const closeMissing = (orderId: string) => transaction(tx => closeMissingStripeCheckout(tx, orderId));

let db: ReturnType<typeof startDatabase>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock(0);
  db = startDatabase();
  useTestProperty(1);
});
afterEach(() => { vi.useRealTimers(); useTestProperty(undefined); db?.stop(); });

function reserve(plate = 'ABC1', hold = 5 * minute, ends = 20 * minute, email = 'guest@example.com') {
  return transaction(tx => reserveGuestPermit(tx, {
    plate, make: 'Ford', email, mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300,
    startsAt: tx.now, endsAt: shift(ends), holdUntil: shift(hold), termsVersion: '2026-12-21',
  }));
}

function checkout(plate = 'ABC1') {
  const booking = reserve(plate);
  const sessionId = 'cs_' + booking.orderId;
  expect(save(booking.orderId, sessionId)).toBe(true);
  return { ...booking, sessionId };
}

function settle(orderId: string, sessionId: string) {
  return transaction(tx => settleOrder(tx, { orderId, sessionId, paymentIntentId: 'pi_' + orderId, amountCents: 300 }));
}

function activate(plate = 'ABC1') {
  const booking = checkout(plate);
  expect(settle(booking.orderId, booking.sessionId)).toBe('activated');
  return { ...booking, notice: notices().find(row => row.permitId === booking.permitId)! };
}

function activePermit(id: string, endsAt: string) {
  sql('INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id) ' +
    "VALUES ($1,$1,$2,'Ford','guest@example.com','hourly','active','manual',$3,$4,$3,current_property())",
  [id, id.toUpperCase(), shift(-2 * day), endsAt]);
}

function setHold(id: string, hold: string | null) {
  sql('UPDATE main.orders SET hold_expires_at=$2 WHERE id=$1 AND property_id=current_property()', [id, hold]);
}

function setCheck(id: string, checkedAt: string | null) {
  sql('UPDATE main.orders SET last_stripe_check_at=$2 WHERE id=$1 AND property_id=current_property()', [id, checkedAt]);
}

function setCreated(id: string, createdAt: string) {
  sql('UPDATE main.orders SET created_at=$2 WHERE id=$1 AND property_id=current_property()', [id, createdAt]);
}

async function race() {
  const signal = new SharedArrayBuffer(4);
  const workers = Array.from({ length: 2 }, () => new Worker(new URL('./job-race-worker.ts', import.meta.url), {
    workerData: { file: db.file, signal, now },
    execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'],
  }));
  const results = await Promise.allSettled(workers.map(worker => new Promise<{ notice?: string; orders: string[] }>((resolve, reject) => {
    let result: { notice?: string; orders: string[] } | undefined;
    let failure: unknown;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => failure ? reject(failure) : code || !result ? reject(new Error('Worker exit ' + code)) : resolve(result));
  })));
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

test('lapsed holds release slots; same identity replaces hold and returns session', () => {
  sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()');
  const original = checkout();
  const replacement = reserve('ABC1', 5 * minute, 20 * minute, 'guest@EXAMPLE.COM');
  expect(replacement.replacedSessionIds).toEqual([original.sessionId]);
  expect(permits().find(row => row.id === replacement.permitId)?.email).toBe('guest@EXAMPLE.COM');
  expect(orders().find(row => row.id === original.orderId)?.status).toBe('void');
  setHold(replacement.orderId, shift(-minute));
  expect(reserve('NEW')).toBeDefined();
  enqueue();
  expect(permits().find(row => row.id === replacement.permitId)?.status).toBe('void');
  expect(orders().find(row => row.id === replacement.orderId)?.status).toBe('void');
});

test('holds lapse at and before their end; a lapsed extension leaves its permit active', () => {
  const cases = [-1, 0, 1].map((offset, index) => {
    const booking = reserve('EDGE' + index);
    setHold(booking.orderId, shift(offset));
    return { ...booking, status: offset <= 0 ? 'void' : 'pending' };
  });
  const { permitId } = activate('EXT');
  const extension = transaction(tx => reserveExtension(tx, {
    permitId, previousEndsAt: shift(20 * minute), newEndsAt: shift(40 * minute), mode: 'hourly',
    quantity: 60, unitRateCents: 300, amountCents: 300, holdUntil: shift(minute),
  }));
  setHold(extension.orderId, now);

  enqueue();

  for (const row of cases) {
    expect(permits().find(permit => permit.id === row.permitId)?.status).toBe(row.status);
    expect(orders().find(order => order.id === row.orderId)?.status).toBe(row.status);
  }
  expect(permits().find(permit => permit.id === permitId)).toMatchObject({ status: 'active', endsAt: shift(20 * minute) });
  expect(orders().find(order => order.id === extension.orderId)?.status).toBe('void');
});

test('reminder windows include the exact reminder limit and exclude notices 24 hours old', () => {
  const cases = [
    ['now', 0], ['inside', 1], ['limit', 30 * minute], ['beyond', 30 * minute + 1],
    ['recent', -day + 1], ['old', -day], ['older', -day - 1],
  ] as const;
  for (const [id, ends] of cases) activePermit(id, shift(ends));

  enqueue();
  enqueue();

  expect(notices().map(row => row.dedupeKey).sort()).toEqual([
    'expired:now:' + now, 'expired:recent:' + shift(-day + 1),
    'expiring:inside:' + shift(1), 'expiring:limit:' + shift(30 * minute),
  ].sort());
});

test('extending a permit after its reminder gives the new end its own reminder', () => {
  const { permitId } = activate();
  enqueue();
  const previousEndsAt = shift(20 * minute);
  const newEndsAt = shift(29 * minute);
  const { orderId } = transaction(tx => reserveExtension(tx, {
    permitId, previousEndsAt, newEndsAt, mode: 'hourly', quantity: 60,
    unitRateCents: 300, amountCents: 300, holdUntil: shift(minute),
  }));
  expect(save(orderId, 'cs_extension')).toBe(true);
  expect(settle(orderId, 'cs_extension')).toBe('extended');
  enqueue();
  enqueue();

  expect(notices().filter(row => row.kind === 'expiring').map(row => row.dedupeKey).sort())
    .toEqual([noticeKey('expiring', permitId, previousEndsAt), noticeKey('expiring', permitId, newEndsAt)]);
});

test('notifications dedupe, concurrent claims are disjoint, retries stop at five', async () => {
  activate();
  enqueue();
  enqueue();
  expect(notices()).toHaveLength(2);
  const checkoutId = checkout('CRON').orderId;
  setCreated(checkoutId, shift(-3 * minute));
  const claims = await race();
  const ids = claims.map(row => row.notice!);
  expect(ids.slice().sort()).toEqual(notices().map(row => row.id));
  expect(claims.flatMap(row => row.orders)).toEqual([checkoutId]);
  expect(claimCheckouts()).toEqual([]);
  expect(claim()).toBeUndefined();

  finish(ids[1], true);
  let elapsed = 0;
  const waits = [1, 5, 15, 60, 60];
  for (const [index, wait] of waits.entries()) {
    finish(ids[0], false, 'delivery failed');
    expect(notices().find(row => row.id === ids[0])).toMatchObject({
      status: index === 4 ? 'failed' : 'pending', attempts: index + 1, lockedAt: null,
      sentAt: null, lastError: 'delivery failed', nextAttemptAt: shift(elapsed + wait * minute),
    });
    elapsed += wait * minute;
    clock(elapsed - 1);
    expect(claim()).toBeUndefined();
    clock(elapsed);
    if (index < 4) expect(claim()).toMatchObject({ id: ids[0], attempts: index + 2, status: 'sending', lockedAt: shift(elapsed) });
  }
  expect(claim()).toBeUndefined();
});

test('abandoned notification claims are reclaimed and bounded; settings toggles are respected', () => {
  const { notice } = activate();
  expect(claim()).toMatchObject({ id: notice.id, attempts: 1, lockedAt: now, status: 'sending' });
  const interval = 10 * minute + 1;
  for (let attempt = 1; attempt <= 5; attempt++) {
    clock(attempt * interval - 1);
    expect(claim()).toBeUndefined();
    expect(notices()[0].status).toBe('sending');
    clock(attempt * interval);
    if (attempt < 5) expect(claim()).toMatchObject({ id: notice.id, attempts: attempt + 1, lockedAt: shift(attempt * interval) });
    else expect(claim()).toBeUndefined();
  }
  expect(notices()[0]).toMatchObject({ status: 'failed', attempts: 5, lockedAt: null });
  expect(claim()).toBeUndefined();

  sql('UPDATE main.settings SET notify_expiring=0,notify_expired=0 WHERE property_id=current_property()');
  activePermit('soon', shift(55 * minute));
  activePermit('over', shift(40 * minute));
  enqueue();
  expect(notices()).toHaveLength(1);
});

test("settlement's best-effort job delivers at most one row", () => {
  activate('FIRST');
  activate('SECOND');
  expect(notices().map(row => row.status)).toEqual(['pending', 'pending']);
  const job = claim()!;
  expect(job.id).toBe(notices()[0].id);
  finish(job.id, true);
  expect(notices().map(({ status, attempts }) => ({ status, attempts })))
    .toEqual([{ status: 'sent', attempts: 1 }, { status: 'pending', attempts: 0 }]);
});

test('SMTP failures retry at most five times and store a safe error', () => {
  activate();
  const safeError = 'Brevo could not send the email. Check the SMTP login and key, verify the sender in Brevo, and make sure blocking unknown IPs for SMTP keys is off in Brevo Settings > Security > Authorized IPs.';
  const claimed = [];
  for (let attempt = 0; attempt < 7; attempt++) {
    clock(attempt * 61 * minute);
    const job = claim();
    if (job) {
      claimed.push(job.attempts);
      finish(job.id, false, safeError);
    }
  }
  expect(claimed).toEqual([1, 2, 3, 4, 5]);
  expect(notices()[0]).toMatchObject({ status: 'failed', attempts: 5, sentAt: null, lastError: safeError });
});

test('retries a failed notification and reuses its Message-ID after a stale claim', () => {
  const { notice } = activate();
  expect(claim()?.dedupeKey).toBe(notice.dedupeKey);
  finish(notice.id, false, 'Delivery failed');
  expect(notices()[0]).toMatchObject({ status: 'pending', attempts: 1, sentAt: null });
  clock(minute);
  const retry = claim()!;
  expect(retry.dedupeKey).toBe(notice.dedupeKey);
  finish(retry.id, true);
  expect(claim()).toBeUndefined();
  sql("UPDATE main.notifications SET status='sending',locked_at=$2 WHERE id=$1 AND property_id=current_property()", [notice.id, now]);
  clock(11 * minute);
  const reclaimed = claim()!;
  expect(reclaimed.dedupeKey).toBe(retry.dedupeKey);
  finish(reclaimed.id, true);
  expect(notices()[0]).toMatchObject({ status: 'sent', attempts: 3 });
});

test('both stale reminder types are marked skipped without sending', () => {
  activePermit('soon', shift(minute));
  activePermit('over', shift(-minute));
  enqueue();
  sql('UPDATE main.permits SET ends_at=$1 WHERE property_id=current_property()', [shift(60 * minute)]);
  for (let count = 0; count < 2; count++) {
    const job = claim()!;
    expect(job.dedupeKey).not.toBe(noticeKey(job.kind, job.permitId, shift(60 * minute)));
    finish(job.id, true, 'skipped: stale');
    expect(notices().find(row => row.id === job.id)).toMatchObject({
      status: 'sent', lastError: 'skipped: stale', sentAt: now, lockedAt: null,
    });
  }
  expect(notices().map(row => row.kind).sort()).toEqual(['expired', 'expiring']);
  expect(claim()).toBeUndefined();
});

test('cron leaves a property that is not set up alone', () => {
  const booking = reserve();
  setHold(booking.orderId, now);
  activePermit('soon', shift(minute));
  activePermit('over', shift(-minute));
  sql('DELETE FROM main.settings WHERE property_id=current_property()');
  enqueue();
  expect(claim()).toBeUndefined();
  expect(notices()).toEqual([]);
  expect(orders().find(row => row.id === booking.orderId)?.status).toBe('void');
  expect(permits().find(row => row.id === booking.permitId)?.status).toBe('void');
});

test('finish changes only a sending row and refuses an unknown id', () => {
  const { notice } = activate();
  finish(notice.id, true, 'ignored');
  expect(notices()).toEqual([notice]);
  expect(() => finish('missing', true)).toThrow(expect.objectContaining({ code: 'not_found', message: 'not_found' }));
  expect(claim()?.id).toBe(notice.id);
  finish(notice.id, true);
  const sent = notices()[0];
  expect(sent).toMatchObject({ status: 'sent', sentAt: now, nextAttemptAt: shift(minute), lockedAt: null, lastError: null });
  finish(notice.id, false, 'ignored');
  expect(notices()).toEqual([sent]);
});

test('due notices are claimed by next attempt and then id', () => {
  activate('FIRST');
  activate('SECOND');
  activate('THIRD');
  const [first, second, third] = notices();
  sql('UPDATE main.notifications SET next_attempt_at=$2 WHERE id=$1 AND property_id=current_property()', [third.id, shift(-1)]);
  expect([claim()?.id, claim()?.id, claim()?.id]).toEqual([third.id, first.id, second.id]);
  expect(claim()).toBeUndefined();
});

test('expires a lapsed hold despite a recent Stripe check before the lapse', () => {
  const { orderId, sessionId, permitId } = checkout();
  setHold(orderId, shift(-10_000));
  setCheck(orderId, shift(-20_000));
  expect(claimCheckouts()).toMatchObject([{ id: orderId, stripeSessionId: sessionId, status: 'pending', holdExpiresAt: shift(-10_000), lastStripeCheckAt: now }]);
  expect(claimCheckouts()).toEqual([]);
  transaction(tx => voidOrder(tx, orderId));
  close(orderId);
  expect(orders()).toMatchObject([{ id: orderId, status: 'void', stripeSessionClosedAt: now }]);
  expect(permits()).toMatchObject([{ id: permitId, status: 'void' }]);
  clock(3 * minute);
  expect(claimCheckouts()).toEqual([]);
});

test('keeps a still-held pending checkout open', () => {
  const { orderId } = checkout();
  setCheck(orderId, shift(-3 * minute));
  expect(claimCheckouts()).toMatchObject([{ id: orderId, status: 'pending', lastStripeCheckAt: now }]);
  expect(orders()).toMatchObject([{ id: orderId, status: 'pending', lastStripeCheckAt: now, stripeSessionClosedAt: null }]);
  clock(2 * minute);
  expect(claimCheckouts()).toEqual([]);
  clock(2 * minute + 1);
  expect(claimCheckouts()).toMatchObject([{ id: orderId, lastStripeCheckAt: shift(2 * minute + 1) }]);
});

test('incident checkout_missing comes from real Stripe resource_missing response', () => {
  const { orderId, sessionId } = checkout();
  setCreated(orderId, shift(-5 * minute));
  expect(claimCheckouts()).toMatchObject([{ id: orderId, stripeSessionId: sessionId, lastStripeCheckAt: now }]);
  closeMissing(orderId);
  expect(orders()).toMatchObject([{ stripeSessionClosedAt: null }]);
  clock(3 * day - 5 * minute);
  closeMissing(orderId);
  expect(orders()).toMatchObject([{ stripeSessionClosedAt: null }]);
  clock(3 * day - 5 * minute + 1);
  closeMissing(orderId);
  expect(orders()).toMatchObject([{ status: 'pending', stripeSessionClosedAt: shift(3 * day - 5 * minute + 1) }]);
  expect(claimCheckouts()).toEqual([]);
});

test('recovers a paid guest who never returns and whose webhook stays lost', () => {
  const { orderId, permitId, sessionId } = checkout();
  clock(10 * minute);
  enqueue();
  expect(orders()).toMatchObject([{ id: orderId, status: 'void' }]);
  const [due] = claimCheckouts();
  expect(due).toMatchObject({ id: orderId, status: 'void', stripeSessionId: sessionId });
  expect(settle(due.id, due.stripeSessionId)).toBe('activated');
  expect(orders()).toMatchObject([{ id: orderId, status: 'paid', stripePaymentIntentId: 'pi_' + orderId }]);
  expect(permits()).toMatchObject([{ id: permitId, status: 'active', endsAt: shift(20 * minute) }]);
  expect(notices()).toMatchObject([{ permitId, kind: 'confirmation' }]);
  expect(claimCheckouts()).toEqual([]);
});

test('checkout claims filter records and cap each batch at ten, oldest checked first', () => {
  const eligible = Array.from({ length: 12 }, (_, index) => checkout('CAR' + index).orderId);
  for (const [index, id] of eligible.entries()) {
    setCreated(id, shift(-4 * minute));
    if (index < 10) setCheck(id, shift(-3 * minute));
  }
  transaction(tx => voidOrder(tx, eligible[0]));
  const closed = checkout('CLOSED');
  setCreated(closed.orderId, shift(-5 * minute));
  close(closed.orderId);
  const paid = activate('PAID');
  setCreated(paid.orderId, shift(-5 * minute));
  const refund = checkout('REFUND');
  setCreated(refund.orderId, shift(-5 * minute));
  sql("UPDATE main.orders SET status='refund_due' WHERE id=$1 AND property_id=current_property()", [refund.orderId]);
  const missing = reserve('MISSING');
  setCreated(missing.orderId, shift(-5 * minute));
  const offline = checkout('OFFLINE');
  setCreated(offline.orderId, shift(-5 * minute));
  sql("UPDATE main.orders SET method='offline' WHERE id=$1 AND property_id=current_property()", [offline.orderId]);
  const expected = [...eligible.slice(10).sort(), ...eligible.slice(0, 10).sort()];

  expect(claimCheckouts().map(row => row.id)).toEqual(expected.slice(0, 10));
  expect(claimCheckouts().map(row => row.id)).toEqual(expected.slice(10));
  expect(claimCheckouts()).toEqual([]);
});

test('checkout is due exactly at lapse only if its previous check preceded the lapse', () => {
  const before = checkout('BEFORE').orderId;
  const equal = checkout('EQUAL').orderId;
  const after = checkout('AFTER').orderId;
  const never = checkout('NEVER').orderId;
  for (const id of [before, equal, after, never]) setHold(id, now);
  setCheck(before, shift(-1));
  setCheck(equal, now);
  setCheck(after, shift(1));
  clock(-1);
  expect(claimCheckouts()).toEqual([]);
  clock(0);
  expect(claimCheckouts().map(row => row.id)).toEqual([before, never]);
  expect(claimCheckouts()).toEqual([]);
});

test('saving a session requires exactly a pending order and a live hold', () => {
  const booking = reserve();
  expect(save('missing', 'cs_missing')).toBe(false);
  for (const [index, hold] of [shift(-1), now, null].entries()) {
    setHold(booking.orderId, hold);
    expect(save(booking.orderId, 'cs_invalid_' + index)).toBe(false);
    expect(orders()[0].stripeSessionId).toBeNull();
  }
  setHold(booking.orderId, shift(1));
  expect(save(booking.orderId, 'cs_first')).toBe(true);
  close(booking.orderId);
  sql("UPDATE main.orders SET method='offline' WHERE id=$1 AND property_id=current_property()", [booking.orderId]);
  expect(save(booking.orderId, 'cs_replacement')).toBe(true);
  transaction(tx => voidOrder(tx, booking.orderId));
  expect(save(booking.orderId, 'cs_void')).toBe(false);
  expect(orders()[0].stripeSessionId).toBe('cs_replacement');
});

test('property 101 cannot see or change property 1 job records', () => {
  const { orderId } = checkout();
  setCreated(orderId, shift(-4 * day));
  setHold(orderId, shift(-1));
  const live = checkout('LIVE');
  const ready = activate('READY');
  const sending = claim()!;
  expect(sending.id).toBe(ready.notice.id);
  const exhausted = activate('LIMIT').notice;
  sql('UPDATE main.notifications SET attempts=5 WHERE id=$1 AND property_id=current_property()', [exhausted.id]);
  activePermit('due', shift(minute));
  const snapshot = { orders: orders(), permits: permits(), notices: notices() };

  useTestProperty(101);
  expect(() => finish(sending.id, true)).toThrow('not_found');
  expect(save(live.orderId, 'cs_foreign')).toBe(false);
  close(orderId);
  closeMissing(orderId);
  enqueue();
  const localIds = notices().map(row => row.id);
  expect(localIds).toContain('notification-101');
  expect(localIds).not.toContain(sending.id);
  for (let count = 0; count < localIds.length; count++) {
    const job = claim()!;
    expect(localIds).toContain(job.id);
    finish(job.id, true);
  }
  expect(claim()).toBeUndefined();
  expect(claimCheckouts()).toEqual([]);

  useTestProperty(1);
  expect({ orders: orders(), permits: permits(), notices: notices() }).toEqual(snapshot);
  expect(claimCheckouts()).toMatchObject([{ id: orderId }]);
  enqueue();
  expect(notices().find(row => row.permitId === 'due')).toMatchObject({ kind: 'expiring' });
  expect(claim()).toMatchObject({ kind: 'expiring' });
  expect(notices().find(row => row.id === exhausted.id)).toMatchObject({ status: 'failed', attempts: 5 });
});

test('only unpaid holds lapse, and a permit with no live checkout is released', () => {
  const paid = activate();
  setHold(paid.orderId, shift(-minute));
  const left = reserve('LEFT1', 5 * minute, 20 * minute, 'left@example.com');
  sql("UPDATE main.orders SET status='void' WHERE id=$1", [left.orderId]);
  enqueue();
  expect(orders().find(row => row.id === paid.orderId)?.status).toBe('paid');
  expect(permits().find(row => row.id === paid.permitId)?.status).toBe('active');
  expect(permits().find(row => row.id === left.permitId)?.status).toBe('void');
});

test.each([['expiring', 1, 0], ['expired', 0, 1]])('only the %s notice is queued when only it is on', (kind, expiring, expired) => {
  sql('UPDATE main.settings SET notify_expiring=$1,notify_expired=$2 WHERE property_id=current_property()', [expiring, expired]);
  activePermit('soon', shift(minute));
  activePermit('over', shift(-minute));
  enqueue();
  expect(notices().map(row => row.kind)).toEqual([kind]);
});
