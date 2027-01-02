import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useTestProperty } from '../../lib/db';
import { bookingRefusals, occupiedCount, reserveExtension, reserveGuestPermit, settleOrder, voidOrder } from '../../lib/server/booking';
import { expectedReservationErrors } from '../../lib/server/checkout';
import { transaction, type SqlValue } from '../../lib/sqlite';
import { startDatabase } from './harness';

let db: ReturnType<typeof startDatabase>;
beforeEach(() => { db = startDatabase(); useTestProperty(1); });
afterEach(() => { vi.useRealTimers(); useTestProperty(undefined); db?.stop(); });

const shift = (time: string, ms: number) => new Date(Date.parse(time) + ms).toISOString();
const sql = <T>(statement: string, params?: SqlValue[]) => transaction(tx => tx.query<T>(statement, params));
const capacity = (n: number) => sql('UPDATE main.settings SET capacity=$1 WHERE property_id=current_property()', [n]);
const endOf = (id: string) => sql<{ endsAt: string }>('SELECT ends_at FROM permits WHERE id=$1', [id])[0].endsAt;
const permitStatus = (id: string) => sql<{ status: string }>('SELECT status FROM permits WHERE id=$1', [id])[0].status;
const orderStatus = (id: string) => sql<{ status: string }>('SELECT status FROM orders WHERE id=$1', [id])[0].status;
const voided = (id: string) => transaction(tx => voidOrder(tx, id));

function reserve(overrides: Partial<Parameters<typeof reserveGuestPermit>[1]> = {}) {
  return transaction(tx => reserveGuestPermit(tx, {
    plate: 'ABC1', make: 'Ford', email: 'guest@example.com', mode: 'hourly',
    quantity: 60, unitRateCents: 300, amountCents: 300,
    startsAt: tx.now, endsAt: shift(tx.now, 3_600_000), holdUntil: shift(tx.now, 2_160_000),
    termsVersion: '2026-12-21', ...overrides,
  }));
}
function session(orderId: string) {
  const id = `cs_${orderId}`;
  sql('UPDATE main.orders SET stripe_session_id=$2 WHERE id=$1', [orderId, id]);
  return id;
}
function settle(orderId: string, sessionId = `cs_${orderId}`, amountCents = 300) {
  return transaction(tx => settleOrder(tx, { orderId, sessionId, paymentIntentId: `pi_${orderId}`, amountCents }));
}
function extension(permitId: string, previousEndsAt: string, newEndsAt = shift(previousEndsAt, 3_600_000)) {
  return transaction(tx => reserveExtension(tx, {
    permitId, previousEndsAt, newEndsAt, mode: 'hourly', quantity: 60,
    unitRateCents: 300, amountCents: 300, holdUntil: shift(tx.now, 2_160_000),
  }));
}

async function race(kind: 'duplicate' | 'last-space' | 'capacity' | 'settlement', count: number, orderId?: string) {
  const signal = new SharedArrayBuffer(8);
  const workers = Array.from({ length: count }, (_, index) => new Worker(new URL('./booking-race-worker.ts', import.meta.url), {
    workerData: { file: db.file, signal, kind, count, index, orderId },
    execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'],
  }));
  const settled = await Promise.allSettled(workers.map(worker => new Promise<string[]>((resolve, reject) => {
    let result: string[] | undefined;
    let failure: unknown;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => failure ? reject(failure) : code || !result ? reject(new Error(`worker exit ${code}`)) : resolve(result));
  })));
  return settled.flatMap(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

test('guest reservations require plate and make and accept missing room and color', () => {
  expect(() => reserve({ plate: null, make: 'Toyota' })).toThrow(expect.objectContaining({ code: 'invalid_license_plate' }));
  expect(() => reserve({ plate: 'ABC123456' })).toThrow('invalid_license_plate');
  expect(() => reserve({ plate: 'ABC1234', make: null })).toThrow(expect.objectContaining({ code: 'vehicle_make_required' }));
  expect(() => reserve({ plate: 'ABC1234', make: ' \t ' })).toThrow(expect.objectContaining({ code: 'vehicle_make_required' }));
  expect(sql('SELECT count(*) AS count FROM permits')).toEqual([{ count: 0 }]);
  const { permitId, orderId } = reserve({ plate: 'ABC1234', make: ' Toyota ' });
  expect(sql('SELECT plate,make FROM permits WHERE id=$1', [permitId])).toEqual([{ plate: 'ABC1234', make: 'Toyota' }]);
  session(orderId);
  expect(settle(orderId)).toBe('activated');
});

test('active parking rejects the same plate and email without another order or occupied space', () => {
  const original = reserve();
  session(original.orderId);
  expect(settle(original.orderId)).toBe('activated');
  expect(() => reserve()).toThrow('already_has_parking');
  expect(sql('SELECT count(*) AS n FROM permits')).toEqual([{ n: 1 }]);
  expect(sql('SELECT count(*) AS n FROM orders')).toEqual([{ n: 1 }]);
  expect(transaction(occupiedCount)).toBe(1);
});

for (const email of ['guest@example.com', 'Guest@EXAMPLE.COM']) {
  for (const firstToSettle of ['original', 'replacement']) {
    test(`two paid initial checkouts refund the second settlement with spare capacity: ${email}, ${firstToSettle} first`, () => {
      const original = reserve();
      session(original.orderId);
      const replacement = reserve({ email });
      session(replacement.orderId);
      expect(replacement.replacedSessionIds).toEqual([`cs_${original.orderId}`]);
      const [first, second] = firstToSettle === 'original' ? [original, replacement] : [replacement, original];

      expect(settle(first.orderId)).toBe('activated');
      expect(settle(second.orderId)).toBe('refund_due');
      expect(settle(second.orderId)).toBe('refund_due');
      expect(sql('SELECT status,stripe_payment_intent_id,paid_at IS NOT NULL AS paid FROM orders WHERE id=$1', [second.orderId]))
        .toEqual([{ status: 'refund_due', stripePaymentIntentId: `pi_${second.orderId}`, paid: 1 }]);
      expect(transaction(tx => tx.query("SELECT id FROM permits WHERE status='active' AND ends_at>$1", [tx.now])))
        .toEqual([{ id: first.permitId }]);
      expect(transaction(occupiedCount)).toBeLessThan(20);
      expect(sql('SELECT permit_id FROM notifications')).toEqual([{ permitId: first.permitId }]);
    });
  }
}

test('duplicate parking check allows ended permits and different identities', () => {
  for (const [status, plate] of [['expired', 'EXPIRED'], ['cancelled', 'CANCEL'], ['void', 'VOID']]) {
    const original = reserve({ plate });
    session(original.orderId);
    settle(original.orderId);
    if (status === 'expired') {
      transaction(tx => tx.query('UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1',
        [original.permitId, shift(tx.now, -7_200_000), shift(tx.now, -3_600_000)]));
    } else {
      sql('UPDATE main.permits SET status=$2 WHERE id=$1', [original.permitId, status]);
    }
    expect(reserve({ plate })).toBeDefined();
  }
  const active = reserve({ plate: 'ACTIVE' });
  session(active.orderId);
  settle(active.orderId);
  expect(reserve({ plate: 'OTHER' })).toBeDefined();
  expect(reserve({ plate: 'ACTIVE', email: 'other@example.com' })).toBeDefined();
  expect(() => reserve({ plate: 'ACTIVE', email: 'guest@EXAMPLE.COM' })).toThrow('already_has_parking');
});

test('a duplicate reservation waits for settlement to commit before checking active parking', async () => {
  const original = reserve();
  session(original.orderId);
  expect(await race('duplicate', 2, original.orderId)).toEqual(['activated', 'already_has_parking']);
  expect(transaction(occupiedCount)).toBe(1);
});

test('many separate connections cannot reserve beyond capacity', async () => {
  capacity(3);
  const results = await race('capacity', 6);
  expect(results).toHaveLength(30);
  expect(results.filter(result => result === 'reserved')).toHaveLength(3);
  for (const result of results) if (result !== 'reserved') expect(result).toBe('capacity_full');
  expect(sql("SELECT count(*) AS n FROM permits WHERE status='pending'")).toEqual([{ n: 3 }]);
});

test('a competing hold cannot take the last space while a reservation is committing', async () => {
  capacity(1);
  expect(await race('last-space', 2)).toEqual(['reserved', 'capacity_full']);
  expect(transaction(occupiedCount)).toBe(1);
});

test('lapsed holds release slots; same identity replaces hold and returns session', () => {
  capacity(1);
  const a = reserve();
  const sid = session(a.orderId);
  const b = reserve({ email: 'guest@EXAMPLE.COM' });
  expect(b.replacedSessionIds).toEqual([sid]);
  expect(sql('SELECT email FROM permits WHERE id=$1', [b.permitId])).toEqual([{ email: 'guest@EXAMPLE.COM' }]);
  expect(orderStatus(a.orderId)).toBe('void');
  expect(permitStatus(a.permitId)).toBe('void');
  transaction(tx => tx.query('UPDATE main.orders SET hold_expires_at=$2 WHERE id=$1', [b.orderId, shift(tx.now, -60_000)]));
  expect(reserve({ plate: 'NEW' })).toBeDefined();
});

test('concurrent and repeated settlement activates once with one notice; mismatches reject', async () => {
  const a = reserve();
  session(a.orderId);
  expect(() => settle(a.orderId, 'wrong')).toThrow('settlement_mismatch');
  expect(() => settle(a.orderId, undefined, 301)).toThrow('settlement_mismatch');
  const outcomes = await race('settlement', 6, a.orderId);
  expect(outcomes.filter(x => x === 'activated')).toHaveLength(1);
  expect(outcomes.filter(x => x === 'already_settled')).toHaveLength(11);
  expect(settle(a.orderId)).toBe('already_settled');
  expect(sql('SELECT stripe_payment_intent_id FROM orders')).toEqual([{ stripePaymentIntentId: `pi_${a.orderId}` }]);
  expect(sql('SELECT count(*) AS n FROM notifications')).toEqual([{ n: 1 }]);
});

test('late payment with full lot must be refunded', () => {
  capacity(1);
  const a = reserve();
  session(a.orderId);
  voided(a.orderId);
  reserve({ plate: 'OTHER' });
  expect(settle(a.orderId)).toBe('refund_due');
  expect(settle(a.orderId)).toBe('refund_due');
  // Space that frees up later must not turn a payment being refunded into parking.
  capacity(2);
  expect(settle(a.orderId)).toBe('refund_due');
  expect(sql('SELECT count(*) AS n FROM notifications')).toEqual([{ n: 0 }]);
});

test('extension reservation returns pending and unclosed void sessions and voids pending orders', () => {
  const a = reserve();
  session(a.orderId);
  settle(a.orderId);
  const base = endOf(a.permitId);
  const closed = extension(a.permitId, base);
  session(closed.orderId);
  voided(closed.orderId);
  transaction(tx => tx.query('UPDATE main.orders SET stripe_session_closed_at=$2 WHERE id=$1', [closed.orderId, tx.now]));

  const unclosed = extension(a.permitId, base);
  const unclosedSession = session(unclosed.orderId);
  voided(unclosed.orderId);
  const pending = extension(a.permitId, base);
  const pendingSession = session(pending.orderId);

  const replacement = extension(a.permitId, base);
  expect(replacement.replacedSessionIds.sort()).toEqual([unclosedSession, pendingSession].sort());
  const rows = sql<{ id: string; status: string }>("SELECT id,status FROM orders WHERE permit_id=$1 AND kind='extension'", [a.permitId]);
  expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({
    [closed.orderId]: 'void', [unclosed.orderId]: 'void', [pending.orderId]: 'void', [replacement.orderId]: 'pending',
  });
});

test('extensions apply once, reject stale quotes, and superseded payments add their delta', () => {
  const a = reserve();
  session(a.orderId);
  settle(a.orderId);
  const base = endOf(a.permitId);
  const first = extension(a.permitId, base);
  session(first.orderId);
  const second = extension(a.permitId, base);
  session(second.orderId);
  expect(orderStatus(first.orderId)).toBe('void');
  expect(second.replacedSessionIds).toEqual([`cs_${first.orderId}`]);
  expect(settle(second.orderId)).toBe('extended');
  expect(() => extension(a.permitId, base)).toThrow('stale_quote');
  expect(settle(first.orderId)).toBe('extended');
  expect(settle(first.orderId)).toBe('already_settled');
  expect(endOf(a.permitId)).toBe(shift(base, 7_200_000));
  expect(sql("SELECT count(*) AS n FROM notifications WHERE kind='extension'")).toEqual([{ n: 2 }]);
});

test('an expired permit cannot be extended', () => {
  const a = reserve();
  session(a.orderId);
  settle(a.orderId);
  transaction(tx => tx.query('UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1',
    [a.permitId, shift(tx.now, -7_200_000), shift(tx.now, -60_000)]));
  expect(() => extension(a.permitId, endOf(a.permitId))).toThrow('not_extendable');
});

test('expired permit with pending extension still occupies exactly one slot', () => {
  capacity(1);
  const a = reserve();
  session(a.orderId);
  settle(a.orderId);
  const e = extension(a.permitId, endOf(a.permitId));
  session(e.orderId);
  transaction(tx => tx.query('UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1',
    [a.permitId, shift(tx.now, -7_200_000), shift(tx.now, -60_000)]));
  expect(transaction(occupiedCount)).toBe(1);
  expect(() => reserve({ plate: 'OTHER' })).toThrow('capacity_full');
  expect(settle(e.orderId)).toBe('extended');
});

test('refuses an initial order without acceptance and stores the accepted version and server time', () => {
  expect(() => reserve({ termsVersion: null as never })).toThrow(expect.objectContaining({
    code: 'SQLITE_CONSTRAINT_CHECK', message: expect.stringContaining('initial_order_terms'),
  }));
  const before = transaction(tx => tx.now);
  const held = reserve({ termsVersion: '2026-12-21' });
  const [{ termsVersion, termsAcceptedAt }] = sql<{ termsVersion: string; termsAcceptedAt: string }>(
    'SELECT terms_version,terms_accepted_at FROM orders WHERE id=$1', [held.orderId]);
  expect(termsVersion).toBe('2026-12-21');
  expect(Date.parse(termsAcceptedAt)).toBeGreaterThanOrEqual(Date.parse(before));
  expect(Date.parse(termsAcceptedAt)).toBeLessThanOrEqual(Date.now());
  session(held.orderId);
  settle(held.orderId);
  const e = extension(held.permitId, endOf(held.permitId));
  expect(sql('SELECT terms_version,terms_accepted_at FROM orders WHERE id=$1', [e.orderId]))
    .toEqual([{ termsVersion: null, termsAcceptedAt: null }]);
});

test('refunds a checkout paid after its quoted coverage has ended', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = '2026-12-21T12:00:00.000Z';
  vi.setSystemTime(new Date(now));
  capacity(1);
  const { permitId, orderId } = reserve({
    plate: 'EARLY1', mode: 'overnight', quantity: 1, unitRateCents: 2000, amountCents: 2000,
    startsAt: shift(now, -60_000), endsAt: shift(now, 1000),
  });
  const sid = session(orderId);
  vi.setSystemTime(new Date(shift(now, 1100)));
  expect(transaction(tx => tx.query(
    'SELECT new_ends_at<=$2 AS coverage_ended,hold_expires_at>$2 AS hold_live FROM orders WHERE id=$1', [orderId, tx.now])))
    .toEqual([{ coverageEnded: 1, holdLive: 1 }]);
  const outcome = settle(orderId, sid, 2000);
  const [payment] = transaction(tx => tx.query(`SELECT o.status,p.ends_at<=$3 AS expired,
    (SELECT count(*) FROM notifications WHERE permit_id=p.id AND kind='confirmation') AS confirmations
    FROM orders o JOIN permits p ON p.id=o.permit_id WHERE o.id=$1 AND p.id=$2`, [orderId, permitId, tx.now]));
  expect(payment).toEqual({ status: 'refund_due', expired: 1, confirmations: 0 });
  expect(outcome).toBe('refund_due');
});

test('a payment settles until the quoted end and is refunded from that moment', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  const early = reserve({ plate: 'EARLY' });
  const late = reserve({ plate: 'LATE' });
  session(early.orderId);
  session(late.orderId);
  const end = endOf(late.permitId);
  vi.setSystemTime(new Date(shift(end, -1)));
  expect(settle(early.orderId)).toBe('activated');
  vi.setSystemTime(new Date(end));
  expect(settle(late.orderId)).toBe('refund_due');
});

test('a full property and its bookings are isolated from another property', () => {
  capacity(1);
  const local = reserve();
  session(local.orderId);
  expect(settle(local.orderId)).toBe('activated');
  expect(transaction(occupiedCount)).toBe(1);
  const orders = sql('SELECT * FROM orders');
  const permits = sql('SELECT * FROM permits');
  const notices = sql('SELECT * FROM notifications');
  const base = endOf(local.permitId);

  useTestProperty(101);
  capacity(2);
  expect(reserve()).toBeDefined();
  expect(transaction(occupiedCount)).toBe(2);
  expect(() => settle(local.orderId)).toThrow('not_found');
  expect(() => voided(local.orderId)).toThrow('not_found');
  expect(() => extension(local.permitId, base)).toThrow('not_found');

  useTestProperty(1);
  expect(sql('SELECT * FROM orders')).toEqual(orders);
  expect(sql('SELECT * FROM permits')).toEqual(permits);
  expect(sql('SELECT * FROM notifications')).toEqual(notices);
});

test('a hold releases its space exactly at hold_expires_at', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = '2026-12-21T12:00:00.000Z';
  const holdUntil = shift(now, 2_160_000);
  vi.setSystemTime(new Date(now));
  capacity(1);
  reserve({ holdUntil });
  vi.setSystemTime(new Date(shift(holdUntil, -1)));
  expect(transaction(occupiedCount)).toBe(1);
  expect(() => reserve({ plate: 'OTHER' })).toThrow('capacity_full');
  vi.setSystemTime(new Date(holdUntil));
  expect(transaction(occupiedCount)).toBe(0);
  expect(reserve({ plate: 'OTHER' })).toBeDefined();
});

test('an active permit stops occupying, blocking and extending exactly at ends_at', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  capacity(1);
  const a = reserve();
  session(a.orderId);
  settle(a.orderId);
  const end = endOf(a.permitId);
  vi.setSystemTime(new Date(shift(end, -1)));
  expect(transaction(occupiedCount)).toBe(1);
  expect(() => reserve()).toThrow('already_has_parking');
  const e = extension(a.permitId, end);
  expect(orderStatus(e.orderId)).toBe('pending');
  voided(e.orderId);
  vi.setSystemTime(new Date(end));
  expect(transaction(occupiedCount)).toBe(0);
  expect(() => extension(a.permitId, end)).toThrow('not_extendable');
  expect(reserve()).toBeDefined();
});

test('a cancelled permit refunds its payment even with space free', () => {
  const a = reserve();
  session(a.orderId);
  expect(transaction(occupiedCount)).toBe(1);
  sql("UPDATE main.permits SET status='cancelled' WHERE id=$1", [a.permitId]);
  // Its checkout is still open, but the spot is free.
  expect(orderStatus(a.orderId)).toBe('pending');
  expect(transaction(occupiedCount)).toBe(0);
  expect(settle(a.orderId)).toBe('refund_due');
  expect(orderStatus(a.orderId)).toBe('refund_due');
  expect(sql('SELECT * FROM notifications')).toEqual([]);
  expect(sql('SELECT status FROM permits WHERE id=$1', [a.permitId])).toEqual([{ status: 'cancelled' }]);
});

test('a voided order activates if paid late with free space and a paid order cannot be voided', () => {
  capacity(1);
  const a = reserve();
  session(a.orderId);
  voided(a.orderId);
  expect(orderStatus(a.orderId)).toBe('void');
  expect(permitStatus(a.permitId)).toBe('void');
  expect(settle(a.orderId)).toBe('activated');
  const orders = sql('SELECT * FROM orders');
  const permits = sql('SELECT * FROM permits');
  const notices = sql('SELECT * FROM notifications');
  voided(a.orderId);
  expect(orderStatus(a.orderId)).toBe('paid');
  expect(sql('SELECT * FROM orders')).toEqual(orders);
  expect(sql('SELECT * FROM permits')).toEqual(permits);
  expect(sql('SELECT * FROM notifications')).toEqual(notices);
});

test('a refused replacement leaves the old hold pending', () => {
  const a = reserve();
  session(a.orderId);
  reserve({ plate: 'OTHER' });
  capacity(1);
  const orders = sql('SELECT * FROM orders ORDER BY id');
  const permits = sql('SELECT * FROM permits ORDER BY id');
  expect(() => reserve()).toThrow('capacity_full');
  expect(orderStatus(a.orderId)).toBe('pending');
  expect(sql('SELECT * FROM orders ORDER BY id')).toEqual(orders);
  expect(sql('SELECT * FROM permits ORDER BY id')).toEqual(permits);
});

test('missing settings cannot make capacity unlimited', () => {
  const a = reserve();
  session(a.orderId);
  sql('DELETE FROM main.settings WHERE property_id=current_property()');
  expect(() => reserve()).toThrow(/settings/i);
  expect(() => settle(a.orderId)).toThrow(/settings/i);
  expect(orderStatus(a.orderId)).toBe('pending');
});

test('has guest wording for every reservation refusal code', () => {
  const wording = bookingRefusals.map(code => {
    expect(Object.hasOwn(expectedReservationErrors, code), code).toBe(true);
    expect(expectedReservationErrors[code], code).toBeTruthy();
    return expectedReservationErrors[code];
  });
  expect(new Set(wording).size).toBe(bookingRefusals.length);
});
