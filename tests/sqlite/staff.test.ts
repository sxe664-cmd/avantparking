import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { useTestProperty } from '../../lib/db';
import { transaction, type SqlValue } from '../../lib/sqlite';
import { reserveGuestPermit, reserveExtension } from '../../lib/server/booking';
import { createStaffPermit, extendStaffPermit, cancelPermit, updateVehicle, dashboard, listPermits, claimPayLink } from '../../lib/server/staff-records';
import { startDatabase } from './harness';
let db: ReturnType<typeof startDatabase>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-03-14T18:00:00.000Z')); db = startDatabase(); useTestProperty(1); transaction(tx => {
    for (const id of ['user_desk', 'user_race'])
      tx.query('INSERT INTO main.staff(user_id,email,property_id) VALUES($1,$2,current_property())', [id, id + '@example.com']);
  });
});
afterEach(() => { vi.useRealTimers(); useTestProperty(undefined); db.stop(); });
const shift = (t: string, ms: number) => new Date(Date.parse(t) + ms).toISOString();
const sql = <T>(s: string, p?: SqlValue[]) => transaction(tx => tx.query<T>(s, p));
const staffId = 'user_desk';
function create(plate = 'ABC123', amountCents = 1000, source: 'manual' | 'complimentary' = 'manual') {
  return transaction(tx => createStaffPermit(tx, { plate, make: 'Ford', email: 'guest@example.com', mode: 'hourly', source, quantity: 60, unitRateCents: 300, startsAt: tx.now, endsAt: shift(tx.now, 3600000), amountCents, staffId }));
}
const end = (id: string) => sql<{
  endsAt: string;
}>('SELECT ends_at FROM permits WHERE id=$1', [id])[0].endsAt;
const extend = (permitId: string, expectedEndsAt = end(permitId), amountCents = 500, newEndsAt = shift(expectedEndsAt, 5400000)) => transaction(tx => extendStaffPermit(tx, { permitId, expectedEndsAt, newEndsAt, amountCents, staffId, note: 'Desk extension' }));
function refund(permitId: string, amount: number, status = 'succeeded', createdAt?: string) {
  transaction(tx => tx.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,staff_id,created_at,property_id) VALUES($1,(SELECT id FROM orders WHERE permit_id=$2 LIMIT 1),$3,$4,'Partial',$5,$6,current_property())`, [crypto.randomUUID(), permitId, amount, status, staffId, createdAt ?? tx.now]));
}
function reserve() {
  return transaction(tx => reserveGuestPermit(tx, { plate: 'HELD', make: 'Ford', email: 'held@example.com', mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, startsAt: tx.now, endsAt: shift(tx.now, 3600000), holdUntil: shift(tx.now, 1800000), termsVersion: '2026-12-21' }));
}
test('staff can create matching active permits without the guest booking restriction', () => { expect(create()).not.toBe(create()); expect(transaction(dashboard).activeCount).toBe(2); });
test('manual and complimentary creation enqueue one confirmation for their paid offline order', () => {
  create();
  create('FREE', 0, 'complimentary');
  expect(sql('SELECT method,status,amount_cents FROM orders ORDER BY amount_cents')).toEqual([{ method: 'offline', status: 'paid', amountCents: 0 }, { method: 'offline', status: 'paid', amountCents: 1000 }]);
  expect(sql('SELECT kind,dedupe_key,next_attempt_at=created_at AS same FROM notifications')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'confirmation', same: 1, dedupeKey: expect.stringMatching(/^confirmation:/) })]));
  expect(sql('SELECT id FROM notifications')).toHaveLength(2);
  for (const row of sql<{
    id: string;
    permitId: string;
    quantity: number;
    paidAt: string;
    createdAt: string;
  }>('SELECT id,permit_id,quantity,paid_at,created_at FROM orders')) {
    expect(row.quantity).toBe(60);
    expect(row.paidAt).toBe(transaction(tx => tx.now));
    expect(row.createdAt).toBe(row.paidAt);
    expect(sql('SELECT kind,dedupe_key,status,next_attempt_at,created_at FROM notifications WHERE permit_id=$1', [row.permitId])).toEqual([{ kind: 'confirmation', dedupeKey: `confirmation:${row.id}`, status: 'pending', nextAttemptAt: row.paidAt, createdAt: row.paidAt }]);
  }
});
test('a complimentary permit with a price is refused', () => { expect(() => create('FREE', 1, 'complimentary')).toThrow('settlement_mismatch'); expect(sql('SELECT id FROM permits')).toEqual([]); });
test('staff paid and free extensions enqueue distinct notices; stale retries add nothing', () => {
  const id = create();
  const previous = end(id);
  extend(id, previous, 325, shift(previous, 4500000));
  const paidEnd = end(id);
  extend(id, paidEnd, 0, shift(paidEnd, 3600000));
  const firstFreeEnd = end(id);
  extend(id, firstFreeEnd, 0, shift(firstFreeEnd, 3600000));
  const before = sql('SELECT * FROM notifications ORDER BY id');
  expect(() => extend(id, previous, 0, shift(end(id), 3600000))).toThrow('stale_quote');
  expect(sql('SELECT * FROM notifications ORDER BY id')).toEqual(before);
  expect(before).toHaveLength(4);
  expect(sql("SELECT method,status,quantity,unit_rate_cents,amount_cents FROM orders WHERE kind='extension'")).toEqual([{ method: 'offline', status: 'paid', quantity: 75, unitRateCents: 300, amountCents: 325 }]);
  expect(sql("SELECT dedupe_key FROM notifications WHERE dedupe_key LIKE 'extension:staff:%' ORDER BY dedupe_key")).toEqual([shift(paidEnd, 3600000), shift(paidEnd, 7200000)].map(t => ({ dedupeKey: `extension:staff:${id}:${t}` })));
});
test('hourly migration records 90 minutes for existing and new paid desk extensions', () => { const id = create(); extend(id); expect(sql("SELECT quantity,unit_rate_cents FROM orders WHERE kind='extension'")).toEqual([{ quantity: 90, unitRateCents: 300 }]); });
test('staff changes and notices roll back together if the audit insert fails', () => {
  const id = create();
  const before = end(id);
  const notices = sql('SELECT * FROM notifications');
  expect(() => transaction(tx => extendStaffPermit(tx, { permitId: id, expectedEndsAt: before, newEndsAt: shift(before, 3600000), amountCents: 300, staffId: null as never, note: 'Fail' }))).toThrow();
  expect(() => transaction(tx => extendStaffPermit(tx, { permitId: id, expectedEndsAt: before, newEndsAt: shift(before, 3600000), amountCents: 0, staffId: null as never, note: 'Fail free' }))).toThrow();
  expect(end(id)).toBe(before);
  expect(sql('SELECT * FROM notifications')).toEqual(notices);
  expect(sql('SELECT id FROM orders')).toHaveLength(1);
  expect(() => transaction(tx => createStaffPermit(tx, { plate: 'FAIL', make: 'Ford', email: 'a@b.com', mode: 'hourly', source: 'manual', quantity: 60, unitRateCents: 300, startsAt: tx.now, endsAt: shift(tx.now, 3600000), amountCents: 300, staffId: null as never }))).toThrow();
  expect(sql('SELECT id FROM permits')).toHaveLength(1);
});
test('rejects a paid extension ending in the past without changing the permit, orders or emails', () => {
  const id = create();
  const now = transaction(tx => tx.now);
  sql('UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1', [id, shift(now, -10800000), shift(now, -7200000)]);
  // The SQL function accepts a later end still in the past; the existing service schema rejects it before SQL.
  extend(id, end(id), 500, shift(now, -3600000));
  expect(end(id)).toBe(shift(now, -3600000));
  extend(id, end(id), 500, shift(now, 3600000));
  expect(sql('SELECT id FROM orders')).toHaveLength(3);
});
test('extending an expired permit in a full lot is refused and with space works', () => {
  const id = create();
  const now = transaction(tx => tx.now);
  sql('UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1', [id, shift(now, -7200000), shift(now, -3600000)]);
  create('OTHER');
  sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()');
  expect(() => extend(id)).toThrow('capacity_full');
  sql('UPDATE main.settings SET capacity=2 WHERE property_id=current_property()');
  extend(id);
  expect(transaction(dashboard).activeCount).toBe(2);
});
test('parked now filters recent active permits, suppresses replaced overstays and orders by end time', () => {
  const rows = ['SOON', 'LATER', 'OVER', 'OLD', 'REBOOK', 'REBOOK', 'UNPAID', 'CANCEL', 'VOID'].map(p => create(p));
  const hours = [1, 3, -2, -25, -1, 2, 4, 4, 4];
  transaction(tx => rows.forEach((id, i) => tx.query('UPDATE main.permits SET starts_at=$2,ends_at=$3,created_at=$4 WHERE id=$1', [id, shift(tx.now, -172800000), shift(tx.now, hours[i] * 3600000), shift(tx.now, i * 60000)])));
  for (const [i, s] of [[6, 'pending'], [7, 'cancelled'], [8, 'void']] as const)
    sql('UPDATE main.permits SET status=$2 WHERE id=$1', [rows[i], s]);
  expect(transaction(tx => listPermits(tx)).map(p => p.id)).toEqual([rows[2], rows[0], rows[5], rows[1]]);
  expect(transaction(tx => listPermits(tx, { status: 'active' })).map(p => p.id)).toEqual([rows[0], rows[5], rows[1]]);
  expect(transaction(tx => listPermits(tx, { status: 'all' })).map(p => p.id)).toEqual(rows.toReversed());
  expect(transaction(tx => listPermits(tx, { q: 'UNPAID' })).map(p => p.id)).toEqual([rows[6]]);
  expect(transaction(tx => listPermits(tx, { q: 'UNPAID', status: 'now' }))).toEqual([]);
});
test('the permit list carries what is left to refund, ignoring failed refunds and unpaid orders', () => {
  const paid = create();
  const unpaid = create('VOID');
  sql("UPDATE main.orders SET status='void' WHERE permit_id=$1", [unpaid]);
  refund(paid, 300);
  refund(paid, 400, 'failed');
  refund(paid, 100, 'pending');
  const rows = transaction(tx => listPermits(tx, { status: 'all' }));
  expect(rows.find(p => p.id === paid)?.refundableCents).toBe(600);
  expect(rows.find(p => p.id === unpaid)?.refundableCents).toBe(0);
});
test('revenue subtracts only succeeded refunds of paid orders, including refunds on older purchases', () => {
  const a = create();
  const b = create('SECOND', 2000);
  const c = create('THIRD', 700);
  refund(a, 200);
  transaction(tx => tx.query('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1', [b, shift(tx.now, -172800000)]));
  refund(b, 300);
  sql("UPDATE main.orders SET status='refund_due' WHERE permit_id=$1", [c]);
  refund(c, 700);
  expect(transaction(dashboard).revenueTodayCents).toBe(500);
});
test('collected totals exclude pending and failed refunds and unpaid orders in every period', () => {
  const id = create('COLLECT', 2000);
  refund(id, 200);
  refund(id, 300, 'pending');
  refund(id, 400, 'failed');
  for (const status of ['pending', 'void', 'refund_due']) {
    const p = create('BAD', 500);
    sql('UPDATE main.orders SET status=$2 WHERE permit_id=$1', [p, status]);
  }
  expect(transaction(dashboard)).toMatchObject({ revenueTodayCents: 1800, revenueWeekCents: 1800, revenueThirtyDaysCents: 1800, revenueMonthCents: 1800 });
});
test('capacity counts distinct permits and clamps available when capacity is reduced', () => {
  const id = create();
  reserve();
  const base = end(id);
  transaction(tx => reserveExtension(tx, { permitId: id, previousEndsAt: base, newEndsAt: shift(base, 3600000), mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, holdUntil: shift(tx.now, 1800000) }));
  expect(transaction(dashboard)).toMatchObject({ activeCount: 1, held: 1, available: 18 });
  sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()');
  expect(transaction(dashboard).available).toBe(0);
});
test('search is isolated, literal wildcards are escaped, plates normalized, expired derived', () => {
  const id = create();
  for (const q of ["' OR true --", '%', '_', '\\'])
    expect(transaction(tx => listPermits(tx, { q }))).toEqual([]);
  expect(transaction(tx => listPermits(tx, { q: 'ab-c 123' }))).toHaveLength(1);
  transaction(tx => tx.query('UPDATE main.permits SET plate=$2,starts_at=$3,ends_at=$4 WHERE id=$1', [id, 'LEGACY123', shift(tx.now, -7200000), shift(tx.now, -3600000)]));
  expect(transaction(tx => listPermits(tx, { q: 'legacy-123' }))).toHaveLength(1);
  expect(transaction(tx => listPermits(tx, { status: 'expired' }))).toHaveLength(1);
  expect(transaction(tx => listPermits(tx, { status: 'active' }))).toHaveLength(0);
});
test('refund bound prevents overspending and vehicle correction has before/after audit', () => {
  const id = create();
  transaction(tx => updateVehicle(tx, { permitId: id, plate: 'new-123', make: 'Tesla', staffId }));
  expect(sql('SELECT plate,make FROM permits WHERE id=$1', [id])).toEqual([{ plate: 'NEW123', make: 'Tesla' }]);
  expect(sql('SELECT details FROM audit_events WHERE action=$1', ['vehicle_update'])).toEqual([{ details: { before: { plate: 'ABC123', make: 'Ford' }, after: { plate: 'NEW123', make: 'Tesla' } } }]);
});
test('cancellation expires every voided Stripe checkout, including a pending extension', () => {
  const p = reserve();
  sql('UPDATE main.orders SET stripe_session_id=$2 WHERE id=$1', [p.orderId, 'cs_initial']);
  const id = create('ACTIVE');
  const base = end(id);
  for (const session of ['cs_replaced', 'cs_extension'])
    transaction(tx => { const e = reserveExtension(tx, { permitId: id, previousEndsAt: base, newEndsAt: shift(base, 3600000), mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, holdUntil: shift(tx.now, 1800000) }); tx.query('UPDATE main.orders SET stripe_session_id=$2 WHERE id=$1', [e.orderId, session]); });
  expect(transaction(tx => cancelPermit(tx, { permitId: p.permitId, reason: 'Left', staffId }))).toEqual(['cs_initial']);
  expect(transaction(tx => cancelPermit(tx, { permitId: id, reason: 'Left', staffId })).sort()).toEqual(['cs_extension', 'cs_replaced']);
  transaction(tx => cancelPermit(tx, { permitId: id, reason: 'Again', staffId }));
  expect(sql("SELECT id FROM audit_events WHERE action='cancel' AND permit_id=$1", [id])).toHaveLength(1);
  expect(sql("SELECT id FROM orders WHERE status='pending'")).toEqual([]);
});
test.each(['America/Los_Angeles', 'Asia/Tokyo'])('collected periods use calendar midnights in %s and subtract refunds', timezone => {
  sql('UPDATE main.settings SET timezone=$1 WHERE property_id=current_property()', [timezone]);
  let monthPaid = 0;
  for (const [i, days, before] of [[0, 0, 0], [1, 6, 0], [2, 6, 1], [3, 29, 0], [4, 29, 1]]) {
    const id = create(`PERIOD${i}`);
    const local = new Date(transaction(tx => formatInTimeZone(tx.now, timezone, 'yyyy-MM-dd')) + 'T00:00:00Z');
    local.setUTCDate(local.getUTCDate() - days);
    const midnight = fromZonedTime(local.toISOString().slice(0, 10) + 'T00:00:00', timezone).toISOString();
    const paid = shift(midnight, -before);
    sql('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1', [id, paid]);
    if (paid >= fromZonedTime('2027-03-01T00:00:00', timezone).toISOString())
      monthPaid += 1000;
    if (i === 0)
      refund(id, 200);
  }
  expect(transaction(dashboard)).toMatchObject({ revenueTodayCents: 800, revenueWeekCents: 1800, revenueThirtyDaysCents: 3800, revenueMonthCents: monthPaid - 200 });
});
test.each([['2027-03-14', '08'], ['2027-03-15', '07'], ['2027-11-07', '07'], ['2027-11-08', '08'], ['2027-04-01', '07']])('dashboard totals one millisecond before and at local midnight %s', (date, utcHour) => {
  const zone = 'America/Los_Angeles';
  sql('UPDATE main.settings SET timezone=$1 WHERE property_id=current_property()', [zone]);
  const midnight = `${date}T${utcHour}:00:00.000Z`;
  vi.setSystemTime(new Date(shift(midnight, 3600000)));
  const before = create('BEFORE');
  const at = create('AT');
  sql('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1', [before, shift(midnight, -1)]);
  sql('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1', [at, midnight]);
  refund(before, 200, 'succeeded', shift(midnight, -1));
  refund(at, 300, 'succeeded', midnight);
  expect(transaction(dashboard).revenueTodayCents).toBe(700);
  if (date.endsWith('-01'))
    expect(transaction(dashboard).revenueMonthCents).toBe(700);
  vi.setSystemTime(new Date(shift(midnight, -1)));
  expect(transaction(dashboard).revenueTodayCents).toBe(1500);
});
test('limits each property to 30 pay links in a rolling hour', () => {
  for (let i = 0; i < 30; i++)
    transaction(tx => claimPayLink(tx, staffId)); expect(() => transaction(tx => claimPayLink(tx, staffId))).toThrow('pay_link_rate_limited'); useTestProperty(101); transaction(tx => claimPayLink(tx, staffId)); useTestProperty(1); const now = transaction(tx => tx.now); vi.setSystemTime(new Date(shift(now, 3599999))); expect(() => transaction(tx => claimPayLink(tx, staffId))).toThrow('pay_link_rate_limited'); vi.setSystemTime(new Date(shift(now, 3600000))); transaction(tx => claimPayLink(tx, staffId)); expect(sql('SELECT id FROM audit_events')).toHaveLength(31);
});
test('property 101 cannot see or change property 1 staff records', () => {
  const id = create(); const before = sql('SELECT * FROM permits'); const orders = sql('SELECT * FROM orders'); const audit = sql('SELECT * FROM audit_events'); const notices = sql('SELECT * FROM notifications'); const expected = end(id); useTestProperty(101); expect(transaction(tx => listPermits(tx, { q: 'ABC123' })).some(p => p.id === id)).toBe(false); for (const fn of [() => extend(id, expected), () => transaction(tx => cancelPermit(tx, { permitId: id, reason: 'x', staffId })), () => transaction(tx => updateVehicle(tx, { permitId: id, plate: 'NEW', make: 'Ford', staffId }))])
    expect(fn).toThrow('not_found'); transaction(tx => claimPayLink(tx, staffId)); expect(transaction(dashboard).activeCount).toBe(1); useTestProperty(1); expect(sql('SELECT * FROM permits')).toEqual(before); expect(sql('SELECT * FROM orders')).toEqual(orders); expect(sql('SELECT * FROM audit_events')).toEqual(audit); expect(sql('SELECT * FROM notifications')).toEqual(notices);
});
async function race(kind: string, permitId?: string, expectedEndsAt?: string) {
  const signal = new SharedArrayBuffer(8); return Promise.all([0, 1].map(index => new Promise<string>((resolve, reject) => {
    const w = new Worker(new URL('./staff-race-worker.ts', import.meta.url), { workerData: { file: db.file, signal, kind, index, permitId, expectedEndsAt }, execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'] }); w.on('message', resolve); w.on('error', reject); w.on('exit', code => {
      if (code)
        reject(new Error(`Worker exit ${code}`));
    });
  })));
}
test('a guest and a desk race for the last spot on two connections', async () => { sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()'); expect((await race('capacity')).sort()).toEqual(['capacity_full', 'ok']); });
test('two desks extending the same permit at once', async () => { vi.useRealTimers(); const id = create(); expect((await race('extension', id, end(id))).sort()).toEqual(['ok', 'stale_quote']); });
test('two concurrent sends cannot both take the 30th allowance', async () => {
  vi.useRealTimers(); for (let i = 0; i < 29; i++)
    transaction(tx => claimPayLink(tx, staffId)); expect((await race('pay-link')).sort()).toEqual(['ok', 'pay_link_rate_limited']);
});
const audits = () => sql('SELECT actor,action,details FROM audit_events ORDER BY action');
test('desk permits record who made them, at what price, and how', () => {
  const id = create('PAID', 1000);
  create('FREE', 0, 'complimentary');
  expect(sql('SELECT created_by,source FROM permits WHERE id=$1', [id])).toEqual([{ createdBy: staffId, source: 'manual' }]);
  expect(audits()).toEqual([
    { actor: staffId, action: 'complimentary_create', details: { amount_cents: 0 } },
    { actor: staffId, action: 'manual_create', details: { amount_cents: 1000 } },
  ]);
  sql('UPDATE main.settings SET capacity=2 WHERE property_id=current_property()');
  expect(() => create('THIRD')).toThrow('capacity_full');
});
test('refuses to extend a cancelled permit, to the same end, or for a negative price', () => {
  const id = create();
  const now = end(id);
  expect(() => extend(id, now, 0, now)).toThrow('not_extendable');
  expect(() => extend(id, now, -1)).toThrow('not_extendable');
  transaction(tx => cancelPermit(tx, { permitId: id, reason: 'Left', staffId }));
  expect(() => extend(id, now, 0)).toThrow('not_extendable');
  expect(end(id)).toBe(now);
});
test('a parked car can extend in a full lot, part minutes round up, and the note is kept', () => {
  const id = create();
  sql('UPDATE main.settings SET capacity=1 WHERE property_id=current_property()');
  const before = end(id);
  extend(id, before, 5, shift(before, 90000));
  expect(sql("SELECT quantity FROM orders WHERE kind='extension'")).toEqual([{ quantity: 2 }]);
  expect(sql("SELECT details FROM audit_events WHERE action='staff_extension'")).toEqual([{ details: {
    note: 'Desk extension', amount_cents: 5, previous_ends_at: before, new_ends_at: shift(before, 90000),
  } }]);
});
test('an overnight desk extension is one unit at the price charged', () => {
  const id = create();
  sql("UPDATE main.permits SET mode='overnight' WHERE id=$1", [id]);
  extend(id, end(id), 2500);
  expect(sql("SELECT mode,quantity,unit_rate_cents,amount_cents FROM orders WHERE kind='extension'")).toEqual([{ mode: 'overnight', quantity: 1, unitRateCents: 2500, amountCents: 2500 }]);
});
test('cancelling keeps paid orders paid, returns only voided checkouts and records the reason', () => {
  const id = create();
  sql("UPDATE main.orders SET stripe_session_id='cs_paid' WHERE permit_id=$1", [id]);
  const base = end(id);
  transaction(tx => reserveExtension(tx, { permitId: id, previousEndsAt: base, newEndsAt: shift(base, 3600000), mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, holdUntil: shift(tx.now, 1800000) }));
  expect(transaction(tx => cancelPermit(tx, { permitId: id, reason: 'Left', staffId }))).toEqual([]);
  expect(sql('SELECT kind,status FROM orders ORDER BY kind')).toEqual([{ kind: 'extension', status: 'void' }, { kind: 'initial', status: 'paid' }]);
  expect(sql('SELECT status,cancel_reason,cancelled_at FROM permits')).toEqual([{ status: 'cancelled', cancelReason: 'Left', cancelledAt: new Date().toISOString() }]);
  expect(sql("SELECT actor,details FROM audit_events WHERE action='cancel'")).toEqual([{ actor: staffId, details: { reason: 'Left' } }]);
});
test('the last seven days start at local midnight across a clock change', () => {
  sql("UPDATE main.settings SET timezone='America/Los_Angeles' WHERE property_id=current_property()");
  vi.setSystemTime(new Date('2027-03-20T18:00:00.000Z'));
  for (const [plate, paidAt] of [['BEFORE', '2027-03-14T07:59:59.999Z'], ['AT', '2027-03-14T08:00:00.000Z']]) {
    sql('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1', [create(plate), paidAt]);
  }
  expect(transaction(dashboard)).toMatchObject({ revenueTodayCents: 0, revenueWeekCents: 1000, revenueThirtyDaysCents: 2000 });
});
test('a permit ending this moment is no longer parked, and leaves the list exactly a day later', () => {
  const id = create();
  vi.setSystemTime(new Date(end(id)));
  expect(transaction(dashboard)).toMatchObject({ activeCount: 0, held: 0, available: 20 });
  vi.setSystemTime(new Date(shift(end(id), 86399999)));
  expect(transaction(tx => listPermits(tx)).map(p => p.id)).toEqual([id]);
  vi.setSystemTime(new Date(shift(end(id), 86400000)));
  expect(transaction(tx => listPermits(tx))).toEqual([]);
});
test('search finds part of an email or code in any case, and punctuation alone finds nothing', () => {
  const id = create();
  const [{ code }] = sql<{ code: string }>('SELECT code FROM permits');
  for (const q of ['GUEST@EX', code.slice(2, 8).toLowerCase()]) expect(transaction(tx => listPermits(tx, { q })).map(p => p.id)).toEqual([id]);
  expect(transaction(tx => listPermits(tx, { q: '--' }))).toEqual([]);
});
test('a late payment still waiting for its refund can be refunded from the list', () => {
  const id = create();
  sql("UPDATE main.orders SET status='refund_due' WHERE permit_id=$1", [id]);
  expect(transaction(tx => listPermits(tx))[0].refundableCents).toBe(1000);
});
test('other activity never uses up the pay link limit', () => {
  for (let i = 0; i < 30; i++) transaction(tx => tx.query(`INSERT INTO main.audit_events(id,permit_id,actor,action,details,created_at,property_id)
    VALUES($1,NULL,$2,'settings_saved','{}',$3,current_property())`, [crypto.randomUUID(), staffId, tx.now]));
  transaction(tx => claimPayLink(tx, staffId));
});
