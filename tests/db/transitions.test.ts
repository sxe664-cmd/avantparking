import { afterAll, beforeAll, beforeEach, expect, test as vitestTest } from 'vitest';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { seedOtherProperties, startDatabase } from './harness';
let db: Awaited<ReturnType<typeof startDatabase>>;
let previousTest: Promise<void> | undefined;

function test(name: string, run: () => Promise<void>) {
  vitestTest(name, () => {
    const result = run();
    // Vitest can time out while the original test body is still writing to Postgres.
    previousTest = result.then(() => undefined, () => undefined);
    return result;
  });
}

async function finishTogether<T>(operations: Promise<T>[]) {
  try {
    return await Promise.all(operations);
  } finally {
    await Promise.allSettled(operations);
  }
}

beforeAll(async () => { db = await startDatabase(); });
afterAll(async () => {
  await previousTest;
  if (db) await db.stop();
});
beforeEach(async () => {
  await previousTest;
  await db.pool.query('TRUNCATE notifications,audit_events,refunds,orders,permits,staff CASCADE');
  await seedOtherProperties(db.ownerPool);
  await db.pool.query('UPDATE settings SET capacity=20,notify_expiring=true,notify_expired=true WHERE id=1');
});
async function reserve(plate = 'ABC1', email = 'guest@example.com', dbConnection: Pick<typeof db.pool, 'query'> = db.pool) {
  return (await dbConnection.query(`SELECT * FROM reserve_permit('101',$1,'Ford','Blue',$2,'hourly',60,300,300,date_trunc('minute',now()),date_trunc('minute',now())+interval '1 hour',now()+interval '36 minutes','2026-12-21')`, [plate, email])).rows[0];
}
async function session(order: string) {
  const id = `cs_${order}`;
  await db.pool.query('UPDATE orders SET stripe_session_id=$2 WHERE id=$1', [order, id]);
  return id;
}
async function settle(order: string, id = `cs_${order}`, amount = 300) {
  const client = await db.pool.connect();
  try { return (await client.query('SELECT settle_order($1,$2,$3,$4) AS outcome', [order,id,`pi_${order}`,amount])).rows[0].outcome; }
  finally { client.release(); }
}
test('guest reservations require plate and make and accept missing room and color', async () => {
  const reserveGuest = (plate: string | null, make: string | null, room: string | null, color: string | null) =>
    db.pool.query(`SELECT * FROM reserve_guest_permit($1,$2,$3,$4,'guest@example.com','hourly',
      60,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes','2025550127','2026-12-21')`,
    [room, plate, make, color]);

  await expect(reserveGuest(null, 'Toyota', null, '')).rejects.toMatchObject({ code: '23514' });
  await expect(reserveGuest('ABC1234', null, null, '')).rejects.toMatchObject({ code: '23514' });
  await expect(reserveGuest('ABC1234', ' \t ', null, '')).rejects.toMatchObject({ code: '23514' });
  expect((await db.pool.query('SELECT COUNT(*)::int AS count FROM permits')).rows[0].count).toBe(0);

  const { rows: [{ permit_id, order_id }] } = await reserveGuest('ABC1234', ' Toyota ', null, ' \t ');
  const { rows: [permit] } = await db.pool.query('SELECT plate, make, color, room FROM permits WHERE id=$1', [permit_id]);
  expect(permit).toEqual({ plate: 'ABC1234', make: 'Toyota', color: null, room: null });
  await session(order_id);
  expect(await settle(order_id)).toBe('activated');

  await reserveGuest('ABC1235', 'Toyota', ' 204 ', ' White ');
  const { rows: [withDetails] } = await db.pool.query("SELECT room, color FROM permits WHERE plate='ABC1235'");
  expect(withDetails).toEqual({ room: '204', color: 'White' });
});
test('a guest reservation needs no phone number, and one that is given must still be valid', async () => {
  const reserveGuest = (phone: string | null) => db.pool.query(`SELECT * FROM reserve_guest_permit(NULL,'ABC1234','Toyota',NULL,'guest@example.com','hourly',
    60,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes',$1,'2026-12-21')`, [phone]);
  await expect(reserveGuest('call me')).rejects.toThrow('invalid_phone');
  const { rows: [{ permit_id }] } = await reserveGuest(null);
  expect((await db.pool.query('SELECT phone FROM permits WHERE id=$1', [permit_id])).rows).toEqual([{ phone: null }]);
});
test('active parking rejects the same plate and email without another order or occupied space', async () => {
  const original = await reserve();
  await session(original.order_id);
  expect(await settle(original.order_id)).toBe('activated');
  await expect(reserve()).rejects.toThrow('already_has_parking');
  expect((await db.pool.query('SELECT count(*)::int n FROM permits')).rows[0].n).toBe(1);
  expect((await db.pool.query('SELECT count(*)::int n FROM orders')).rows[0].n).toBe(1);
  expect((await db.pool.query('SELECT occupied_count() AS n')).rows[0].n).toBe(1);
});

for (const email of ['guest@example.com', 'Guest@EXAMPLE.COM']) {
  for (const firstToSettle of ['original', 'replacement']) {
    test(`two paid initial checkouts refund the second settlement with spare capacity: ${email}, ${firstToSettle} first`, async () => {
      const original = await reserve();
      await session(original.order_id);
      const replacement = await reserve('ABC1', email);
      await session(replacement.order_id);
      expect(replacement.replaced_session_ids).toEqual([`cs_${original.order_id}`]);
      const [first, second] = firstToSettle === 'original'
        ? [original, replacement] : [replacement, original];

      expect(await settle(first.order_id)).toBe('activated');
      expect(await settle(second.order_id)).toBe('refund_due');
      expect(await settle(second.order_id)).toBe('refund_due');
      expect((await db.pool.query('SELECT status,stripe_payment_intent_id,paid_at IS NOT NULL AS paid FROM orders WHERE id=$1', [second.order_id])).rows)
        .toEqual([{ status: 'refund_due', stripe_payment_intent_id: `pi_${second.order_id}`, paid: true }]);
      expect((await db.pool.query("SELECT id FROM permits WHERE status='active' AND ends_at>now()")).rows)
        .toEqual([{ id: first.permit_id }]);
      expect((await db.pool.query('SELECT occupied_count() AS n')).rows[0].n).toBeLessThan(20);
      expect((await db.pool.query('SELECT permit_id FROM notifications')).rows)
        .toEqual([{ permit_id: first.permit_id }]);
    });
  }
}

test('duplicate parking check allows ended permits and different identities', async () => {
  for (const status of ['expired', 'cancelled', 'void']) {
    const plate = status.toUpperCase();
    const original = await reserve(plate);
    await session(original.order_id);
    await settle(original.order_id);
    if (status === 'expired') {
      await db.pool.query("UPDATE permits SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1", [original.permit_id]);
    } else {
      await db.pool.query('UPDATE permits SET status=$2 WHERE id=$1', [original.permit_id, status]);
    }
    await expect(reserve(plate)).resolves.toBeDefined();
  }
  const active = await reserve('ACTIVE');
  await session(active.order_id);
  await settle(active.order_id);
  await expect(reserve('OTHER')).resolves.toBeDefined();
  await expect(reserve('ACTIVE', 'other@example.com')).resolves.toBeDefined();
  await expect(reserve('ACTIVE', 'guest@EXAMPLE.COM')).rejects.toThrow('already_has_parking');
});

test('a duplicate reservation waits for settlement to commit before checking active parking', async () => {
  const original = await reserve();
  const sid = await session(original.order_id);
  const first = await db.pool.connect();
  const second = await db.pool.connect();
  let competing: Promise<string> | undefined;
  try {
    await first.query('BEGIN');
    await first.query('SELECT settle_order($1,$2,$3,300)', [original.order_id, sid, 'pi_original']);
    const { rows: [{ pid }] } = await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    let finished = false;
    competing = reserve('ABC1', 'guest@example.com', second).then(
      () => { finished = true; return 'reserved'; },
      (error: Error) => { finished = true; return error.message; },
    );
    const deadline = Date.now() + 3000;
    while (!finished) {
      const { rows: [{ blocked }] } = await db.pool.query<{ blocked: boolean }>(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [pid],
      );
      if (blocked || finished) break;
      if (Date.now() > deadline) throw new Error('The duplicate reservation did not reach the database');
      await delay(10);
    }
    await first.query('COMMIT');
    expect(await competing).toBe('already_has_parking');
    expect((await db.pool.query('SELECT occupied_count() AS n')).rows[0].n).toBe(1);
  } finally {
    await first.query('ROLLBACK');
    await competing;
    first.release();
    second.release();
  }
});

test('staff can create matching active permits without the guest booking restriction', async () => {
  const original = await reserve();
  await session(original.order_id);
  await settle(original.order_id);
  const staffId = '00000000-0000-0000-0000-000000000001';
  await db.pool.query("INSERT INTO staff(user_id,email) VALUES($1,'staff@example.com')", [staffId]);
  for (const source of ['manual', 'complimentary']) {
    await expect(db.pool.query(`SELECT create_staff_permit('101','ABC1','Ford','Blue','guest@example.com',
      'hourly',$1,60,300,now(),now()+interval '1 hour',$2,$3)`,
    [source, source === 'manual' ? 300 : 0, staffId])).resolves.toBeDefined();
  }
  expect((await db.pool.query('SELECT occupied_count() AS n')).rows[0].n).toBe(3);
});

test('many separate connections cannot reserve beyond capacity', async () => {
  await db.pool.query('UPDATE settings SET capacity=3');
  const results = await Promise.allSettled(Array.from({length: 30}, (_, i) => reserve(`CAR${i}`)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(3);
  for (const result of results) if (result.status === 'rejected') expect(result.reason.message).toBe('capacity_full');
  expect((await db.pool.query("SELECT count(*)::int n FROM permits WHERE status='pending'")).rows[0].n).toBe(3);
});
test('a competing hold cannot take the last space while a reservation is committing', async () => {
  await db.pool.query('UPDATE settings SET capacity=1');
  const first = await db.pool.connect();
  const second = await db.pool.connect();
  let competing: Promise<string> | undefined;
  try {
    const { rows: [{ pid }] } = await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await first.query('BEGIN');
    await reserve('FIRST', 'first@example.com', first);

    let finished = false;
    competing = reserve('SECOND', 'second@example.com', second).then(
      () => { finished = true; return 'reserved'; },
      (error: Error) => { finished = true; return error.message; },
    );
    // Observe the overlap before committing, whether the contender blocks or slips through.
    const deadline = Date.now() + 3000;
    while (!finished) {
      const { rows: [{ blocked }] } = await db.pool.query<{ blocked: boolean }>(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [pid],
      );
      if (blocked || finished) break;
      if (Date.now() > deadline) throw new Error('The competing reservation did not reach the database');
      await delay(10);
    }
    await first.query('COMMIT');
    expect(await competing).toBe('capacity_full');
    expect((await db.pool.query('SELECT occupied_count() AS occupied')).rows[0].occupied).toBe(1);
  } finally {
    await first.query('ROLLBACK');
    await competing;
    first.release();
    second.release();
  }
});
test('lapsed holds release slots; same identity replaces hold and returns session', async () => {
  await db.pool.query('UPDATE settings SET capacity=1');
  const a = await reserve(); const sid = await session(a.order_id);
  const b = await reserve('ABC1', 'guest@EXAMPLE.COM');
  expect(b.replaced_session_ids).toEqual([sid]);
  expect((await db.pool.query('SELECT email FROM permits WHERE id=$1', [b.permit_id])).rows[0].email).toBe('guest@EXAMPLE.COM');
  expect((await db.pool.query('SELECT status FROM orders WHERE id=$1',[a.order_id])).rows[0].status).toBe('void');
  await db.pool.query("UPDATE orders SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",[b.order_id]);
  await expect(reserve('NEW')).resolves.toBeDefined();
  await db.pool.query('SELECT enqueue_due_notifications()');
  expect((await db.pool.query('SELECT status FROM permits WHERE id=$1',[b.permit_id])).rows[0].status).toBe('void');
});
test('concurrent and repeated settlement activates once with one notice; mismatches reject', async () => {
  const a = await reserve(); await session(a.order_id);
  await expect(settle(a.order_id,'wrong')).rejects.toThrow('settlement_mismatch');
  await expect(settle(a.order_id,undefined,301)).rejects.toThrow('settlement_mismatch');
  const outcomes = await finishTogether(Array.from({length: 12}, () => settle(a.order_id)));
  expect(outcomes.filter(x => x==='activated')).toHaveLength(1);
  expect(outcomes.filter(x => x==='already_settled')).toHaveLength(11);
  expect(await settle(a.order_id)).toBe('already_settled');
  expect((await db.pool.query('SELECT count(*)::int n FROM notifications')).rows[0].n).toBe(1);
});
test('late payment with full lot must be refunded', async () => {
  await db.pool.query('UPDATE settings SET capacity=1');
  const a = await reserve(); await session(a.order_id);
  await db.pool.query('SELECT void_order($1)',[a.order_id]);
  await reserve('OTHER');
  expect(await settle(a.order_id)).toBe('refund_due');
  expect(await settle(a.order_id)).toBe('refund_due');
  expect((await db.pool.query('SELECT count(*)::int n FROM notifications')).rows[0].n).toBe(0);
});
async function extension(pid: string, previous: Date, next: Date) {
  return (await db.pool.query("SELECT * FROM reserve_extension($1,60,'hourly',300,300,$2,$3,now()+interval '36 minutes')",[pid,previous,next])).rows[0];
}
test('extension reservation returns pending and unclosed void sessions and voids pending orders', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const { rows: [{ ends_at: base }] } = await db.pool.query('SELECT ends_at FROM permits WHERE id=$1', [a.permit_id]);
  const next = new Date(base.getTime() + 3600000);
  const closed = await extension(a.permit_id, base, next);
  await session(closed.order_id);
  await db.pool.query('SELECT void_order($1)', [closed.order_id]);
  await db.pool.query('UPDATE orders SET stripe_session_closed_at=now() WHERE id=$1', [closed.order_id]);

  const unclosed = await extension(a.permit_id, base, next);
  const unclosedSession = await session(unclosed.order_id);
  await db.pool.query('SELECT void_order($1)', [unclosed.order_id]);
  const pending = await extension(a.permit_id, base, next);
  const pendingSession = await session(pending.order_id);

  const replacement = await extension(a.permit_id, base, next);
  expect(replacement.replaced_session_ids.sort()).toEqual([unclosedSession, pendingSession].sort());
  const { rows } = await db.pool.query("SELECT id, status FROM orders WHERE permit_id=$1 AND kind='extension'", [a.permit_id]);
  expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({
    [closed.order_id]: 'void',
    [unclosed.order_id]: 'void',
    [pending.order_id]: 'void',
    [replacement.order_id]: 'pending',
  });
});
test('extensions apply once, reject stale quotes, and superseded payments add their delta', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const base = (await db.pool.query('SELECT ends_at FROM permits WHERE id=$1',[a.permit_id])).rows[0].ends_at as Date;
  const next = new Date(base.getTime()+3600000);
  const first = await extension(a.permit_id,base,next); await session(first.order_id);
  const second = await extension(a.permit_id,base,next); await session(second.order_id);
  expect((await db.pool.query('SELECT status FROM orders WHERE id=$1',[first.order_id])).rows[0].status).toBe('void');
  expect(second.replaced_session_ids).toEqual([`cs_${first.order_id}`]);
  expect(await settle(second.order_id)).toBe('extended');
  await expect(extension(a.permit_id,base,next)).rejects.toThrow('stale_quote');
  expect(await settle(first.order_id)).toBe('extended');
  expect(await settle(first.order_id)).toBe('already_settled');
  expect((await db.pool.query('SELECT ends_at FROM permits WHERE id=$1',[a.permit_id])).rows[0].ends_at.getTime()).toBe(base.getTime()+7200000);
  expect((await db.pool.query("SELECT count(*)::int n FROM notifications WHERE kind='extension'")).rows[0].n).toBe(2);
});
test('an expired permit cannot be extended', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  await db.pool.query("UPDATE permits SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 minute' WHERE id=$1",[a.permit_id]);
  const base = (await db.pool.query('SELECT ends_at FROM permits WHERE id=$1',[a.permit_id])).rows[0].ends_at as Date;
  await expect(extension(a.permit_id,base,new Date(base.getTime()+3600000))).rejects.toThrow('not_extendable');
});
test('expired permit with pending extension still occupies exactly one slot', async () => {
  await db.pool.query('UPDATE settings SET capacity=1');
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const base = (await db.pool.query('SELECT ends_at FROM permits WHERE id=$1',[a.permit_id])).rows[0].ends_at;
  const e = await extension(a.permit_id,base,new Date(base.getTime()+3600000)); await session(e.order_id);
  await db.pool.query("UPDATE permits SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 minute' WHERE id=$1",[a.permit_id]);
  await expect(reserve('OTHER')).rejects.toThrow('capacity_full');
  expect(await settle(e.order_id)).toBe('extended');
});
test('refund reservation serializes concurrent requests and failed refunds release allowance', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const refund = () => db.pool.query("SELECT request_refund($1,200,'requested',NULL) id",[a.order_id]);
  const results = await Promise.allSettled([refund(),refund()]);
  expect(results.filter(r => r.status==='fulfilled')).toHaveLength(1);
  const rejected = results.find(r => r.status==='rejected');
  expect(rejected?.status==='rejected' && rejected.reason.message).toBe('over_refund');
  const rid = (await db.pool.query('SELECT id FROM refunds')).rows[0].id;
  await db.pool.query("SELECT finish_refund($1,'failed',NULL)",[rid]);
  const retry = await refund();
  await db.pool.query("SELECT finish_refund($1,'succeeded','re_test')",[retry.rows[0].id]);
  await expect(db.pool.query("SELECT request_refund($1,101,'too much',NULL)",[a.order_id])).rejects.toThrow('over_refund');
});
test('notifications dedupe, concurrent claims are disjoint, retries stop at five', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  await db.pool.query("UPDATE permits SET ends_at=now()+interval '20 minutes' WHERE id=$1",[a.permit_id]);
  await db.pool.query('SELECT enqueue_due_notifications()'); await db.pool.query('SELECT enqueue_due_notifications()');
  expect((await db.pool.query('SELECT count(*)::int n FROM notifications')).rows[0].n).toBe(2);
  const claims = await finishTogether([db.pool.query('SELECT * FROM claim_notifications(1)'),db.pool.query('SELECT * FROM claim_notifications(1)')]);
  const ids = claims.flatMap(c => c.rows.map(r => r.id));
  expect(new Set(ids).size).toBe(2);
  expect((await db.pool.query('SELECT * FROM claim_notifications(10)')).rows).toHaveLength(0);
  await db.pool.query("SELECT finish_notification($1,true,NULL)",[ids[1]]);
  for (let attempt=1; attempt<=5; attempt++) {
    await db.pool.query("SELECT finish_notification($1,false,'delivery failed')",[ids[0]]);
    if (attempt<5) {
      await db.pool.query("UPDATE notifications SET next_attempt_at=now()-interval '1 second' WHERE id=$1",[ids[0]]);
      const claimed = await db.pool.query('SELECT * FROM claim_notifications(10)');
      expect(claimed.rows).toHaveLength(1); expect(claimed.rows[0].attempts).toBe(attempt+1);
    }
  }
  const final = (await db.pool.query('SELECT status,attempts FROM notifications WHERE id=$1',[ids[0]])).rows[0];
  expect(final).toEqual({status:'failed',attempts:5});
  expect((await db.pool.query('SELECT * FROM claim_notifications(10)')).rows).toHaveLength(0);
});
test('abandoned notification claims are reclaimed and bounded; settings toggles are respected', async () => {
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const first = (await db.pool.query('SELECT * FROM claim_notifications(1)')).rows[0];
  for (let attempt=2; attempt<=5; attempt++) {
    await db.pool.query("UPDATE notifications SET locked_at=now()-interval '11 minutes' WHERE id=$1",[first.id]);
    const reclaimed = (await db.pool.query('SELECT * FROM claim_notifications(1)')).rows;
    expect(reclaimed).toHaveLength(1); expect(reclaimed[0].attempts).toBe(attempt);
  }
  await db.pool.query("UPDATE notifications SET locked_at=now()-interval '11 minutes' WHERE id=$1",[first.id]);
  expect((await db.pool.query('SELECT * FROM claim_notifications(1)')).rows).toHaveLength(0);
  expect((await db.pool.query('SELECT status FROM notifications WHERE id=$1',[first.id])).rows[0].status).toBe('failed');
  await db.pool.query('UPDATE settings SET notify_expiring=false,notify_expired=false');
  await db.pool.query("UPDATE permits SET ends_at=now()+interval '10 minutes' WHERE id=$1",[a.permit_id]);
  await db.pool.query('SELECT enqueue_due_notifications()');
  expect((await db.pool.query('SELECT count(*)::int n FROM notifications')).rows[0].n).toBe(1);
});
test('all tables have RLS, only the property scope policy, and transition functions are invokers without public execute', async () => {
  const tables = (await db.pool.query("SELECT relname,relrowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname")).rows;
  expect(tables.map(t => t.relname)).toEqual([
    'audit_events', 'incident_alert_limits', 'mail_account', 'notifications', 'orders', 'permits', 'properties',
    'refunds', 'settings', 'signup_policy', 'staff', 'stripe_accounts',
  ]);
  expect(tables.every(t => t.relrowsecurity)).toBe(true);
  expect((await db.pool.query("SELECT tablename, policyname, roles FROM pg_policies WHERE schemaname='public' ORDER BY 1")).rows)
    .toEqual(['audit_events', 'mail_account', 'notifications', 'orders', 'permits', 'properties', 'refunds', 'settings', 'staff', 'stripe_accounts']
      .map(tablename => ({ tablename, policyname: 'property_scope', roles: '{parking_app}' })));
  expect((await db.pool.query(`
    SELECT a.privilege_type FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'public.mail_account'::regclass AND a.grantee = 0
  `)).rows).toEqual([]);
  const functions = (await db.pool.query("SELECT prosecdef,EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_execute FROM pg_proc WHERE pronamespace='public'::regnamespace")).rows;
  expect(functions).toHaveLength(22); // Includes property staff access changes.
  expect(functions.every(f => !f.prosecdef && !f.public_execute)).toBe(true);
});

test('manual and complimentary creation enqueue one confirmation for their paid offline order', async () => {
  await db.pool.query("INSERT INTO staff(user_id,email) VALUES ('00000000-0000-0000-0000-000000000001','staff@example.com')");
  for (const [source, amount] of [['manual', 300], ['complimentary', 0]] as const) {
    const { rows: [{ id }] } = await db.pool.query(`SELECT create_staff_permit('101','DESK','Ford','Blue','guest@example.com','hourly',$1,60,$2,now(),now()+interval '1 hour',$2,'00000000-0000-0000-0000-000000000001') AS id`, [source, amount]);
    const orders = (await db.pool.query('SELECT * FROM orders WHERE permit_id=$1', [id])).rows;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ method: 'offline', status: 'paid', quantity: 60, amount_cents: amount });
    expect((await db.pool.query('SELECT kind,dedupe_key,status FROM notifications WHERE permit_id=$1', [id])).rows)
      .toEqual([{ kind: 'confirmation', dedupe_key: `confirmation:${orders[0].id}`, status: 'pending' }]);
  }
});

test('hourly migration records 90 minutes for existing and new paid desk extensions', async () => {
  const migration = '0006_hourly_minutes.sql';
  const { pool, stop } = await startDatabase(migration);
  const staffId = '00000000-0000-0000-0000-000000000001';
  // Before migration 0010 a staff row needed its sign-in user, as on Supabase.
  await pool.query("INSERT INTO auth.users VALUES($1,'staff@example.com')", [staffId]);
  try {
    await pool.query("INSERT INTO staff(user_id,email) VALUES ($1,'staff@example.com')", [staffId]);
    const { rows: [{ id }] } = await pool.query(`
      SELECT create_staff_permit('101','DESK','Ford','Blue','guest@example.com','hourly',
        'manual',1,300,now(),now()+interval '1 hour',300,$1) AS id
    `, [staffId]);
    const extend = () => pool.query(`
      SELECT staff_extend(id,ends_at+interval '90 minutes',ends_at,450,$2,'desk')
      FROM permits WHERE id=$1
    `, [id, staffId]);
    const quantities = async () => (await pool.query(`
      SELECT quantity FROM orders WHERE permit_id=$1 AND kind='extension'
      ORDER BY new_ends_at
    `, [id])).rows.map(order => order.quantity);

    await extend();
    expect(await quantities()).toEqual([1]);
    await pool.query(await readFile(`supabase/migrations/${migration}`, 'utf8'));
    expect(await quantities()).toEqual([90]);
    await extend();
    expect(await quantities()).toEqual([90, 90]);
  } finally {
    await stop();
  }
});

test('staff paid and free extensions enqueue distinct notices; stale retries add nothing', async () => {
  await db.pool.query("INSERT INTO staff(user_id,email) VALUES ('00000000-0000-0000-0000-000000000001','staff@example.com')");
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  for (const amount of [325, 0, 0]) {
    const base = (await db.pool.query('SELECT ends_at FROM permits WHERE id=$1', [a.permit_id])).rows[0].ends_at as Date;
    const next = new Date(base.getTime() + (amount ? 4_500_000 : 3_600_000));
    await db.pool.query("SELECT staff_extend($1,$2,$3,$4,'00000000-0000-0000-0000-000000000001','desk')", [a.permit_id, next, base, amount]);
    await expect(db.pool.query("SELECT staff_extend($1,$2,$3,$4,'00000000-0000-0000-0000-000000000001','retry')", [a.permit_id, new Date(next.getTime() + 3600000), base, amount])).rejects.toThrow('stale_quote');
  }
  const orders = (await db.pool.query("SELECT * FROM orders WHERE permit_id=$1 AND kind='extension'", [a.permit_id])).rows;
  expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({ method: 'offline', status: 'paid', quantity: 75, unit_rate_cents: 300, amount_cents: 325 });
  const notices = (await db.pool.query("SELECT kind,dedupe_key,status FROM notifications WHERE permit_id=$1 AND kind='extension' ORDER BY created_at", [a.permit_id])).rows;
  expect(notices).toHaveLength(3);
  expect(notices[0]).toEqual({ kind: 'extension', dedupe_key: `extension:${orders[0].id}`, status: 'pending' });
  const ends = orders[0].new_ends_at.getTime();
  expect(notices.slice(1).map(n => n.dedupe_key)).toEqual([1, 2].map(hours => `extension:staff:${a.permit_id}:${((ends + hours * 3600000) / 1000).toFixed(6)}`));
});

test('staff changes and notices roll back together if the audit insert fails', async () => {
  await db.pool.query("INSERT INTO staff(user_id,email) VALUES ('00000000-0000-0000-0000-000000000001','staff@example.com')");
  const a = await reserve(); await session(a.order_id); await settle(a.order_id);
  const base = (await db.pool.query('SELECT ends_at FROM permits WHERE id=$1', [a.permit_id])).rows[0].ends_at as Date;
  await db.ownerPool.query('ALTER TABLE audit_events ADD CONSTRAINT reject_audit CHECK (false) NOT VALID');
  try {
    await expect(db.pool.query(`SELECT create_staff_permit('101','FAIL','Ford','Blue','guest@example.com','hourly','manual',60,300,now(),now()+interval '1 hour',300,'00000000-0000-0000-0000-000000000001')`)).rejects.toThrow('reject_audit');
    for (const amount of [0, 300]) {
      await expect(db.pool.query("SELECT staff_extend($1,$2,$3,$4,'00000000-0000-0000-0000-000000000001','desk')", [a.permit_id, new Date(base.getTime() + 3600000), base, amount])).rejects.toThrow('reject_audit');
    }
    expect((await db.pool.query('SELECT ends_at FROM permits WHERE id=$1', [a.permit_id])).rows[0].ends_at).toEqual(base);
    for (const table of ['permits', 'orders', 'notifications']) expect((await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(1);
  } finally { await db.ownerPool.query('ALTER TABLE audit_events DROP CONSTRAINT reject_audit'); }
});
