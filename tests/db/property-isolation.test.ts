import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { query, unscopedQuery, withProperty } from '../../lib/db';
import { getSettings, updateSettings } from '../../lib/server/settings';
import { startDatabase } from './harness';

// Runs the app's own query() path (parking_app with row level security) against two properties.
let db: Awaited<ReturnType<typeof startDatabase>>;
let permitAtOne: string;
const staffAtTwo = '00000000-0000-4000-8000-000000000002';

beforeAll(async () => {
  db = await startDatabase();
  vi.stubEnv('DATABASE_URL', `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
  await db.ownerPool.query(`INSERT INTO properties(slug,name,timezone) VALUES ('second','Second','America/New_York');
    INSERT INTO settings SELECT (jsonb_populate_record(s, '{"id":2,"property_id":2,"capacity":1}')).* FROM settings s WHERE property_id=1;
    UPDATE settings SET capacity=1 WHERE property_id=1`);
  await db.ownerPool.query(`INSERT INTO auth.users VALUES ($1,'two@example.com')`, [staffAtTwo]);
  await db.ownerPool.query(`INSERT INTO staff(user_id,email,property_id) VALUES ($1,'two@example.com',2)`, [staffAtTwo]);
  [{ id: permitAtOne }] = await withProperty(1, () => query<{ id: string }>(`SELECT permit_id AS id FROM reserve_guest_permit(NULL,'SAME1','Ford',NULL,
    'guest@example.com','hourly',60,300,300,now(),now()+interval '1 hour',now()+interval '30 minutes',NULL)`));
});
afterAll(async () => { vi.unstubAllEnvs(); await db?.stop(); });

test('a property sees, changes and counts only its own rows', async () => {
  await withProperty(2, async () => {
    expect(await query('SELECT id FROM permits')).toEqual([]);
    expect(await query('SELECT id FROM orders')).toEqual([]);
    expect(await query('UPDATE permits SET plate=$1 RETURNING id', ['STOLEN'])).toEqual([]);
    expect(await query('SELECT property_id, capacity FROM settings')).toEqual([{ propertyId: 2, capacity: 1 }]);
    expect(await query('SELECT id FROM properties')).toEqual([{ id: 2 }]);
    // Property 1's lot is full; property 2's capacity of 1 is still free, and the same plate may park here.
    const [held] = await query<{ id: string }>(`SELECT permit_id AS id FROM reserve_guest_permit(NULL,'SAME1','Ford',NULL,
      'guest@example.com','hourly',60,300,300,now(),now()+interval '1 hour',now()+interval '30 minutes',NULL)`);
    expect(held.id).toEqual(expect.any(String));
  });
  expect(await withProperty(1, () => query('SELECT plate FROM permits'))).toEqual([{ plate: 'SAME1' }]);
  expect(await unscopedQuery('SELECT property_id, count(*)::int AS n FROM permits WHERE property_id IN (1,2) GROUP BY 1 ORDER BY 1'))
    .toEqual([{ propertyId: 1, n: 1 }, { propertyId: 2, n: 1 }]);
});

test("a property cannot write a row into another property or link to another property's rows", async () => {
  const [{ orderId }] = await unscopedQuery<{ orderId: string }>('SELECT id AS order_id FROM orders WHERE permit_id=$1', [permitAtOne]);
  await withProperty(2, async () => {
    // Each insert is valid in every way except that it points at property 1's permit or order.
    for (const [sql, params] of [
      [`INSERT INTO audit_events(permit_id, actor, action) VALUES ($1,'system','probe')`, [permitAtOne]],
      [`INSERT INTO notifications(permit_id, kind, dedupe_key) VALUES ($1,'confirmation','probe')`, [permitAtOne]],
      [`INSERT INTO orders(permit_id, kind, method, quantity, mode, unit_rate_cents, amount_cents, new_ends_at, status)
        VALUES ($1,'initial','offline',1,'hourly',0,0,now(),'paid')`, [permitAtOne]],
      [`INSERT INTO refunds(order_id, amount_cents, reason, status) VALUES ($1,1,'probe','pending')`, [orderId]],
    ] as const) await expect(query(sql, [...params]), sql).rejects.toThrow(/foreign key/);
    await expect(query(`INSERT INTO settings(id,property_id) VALUES (1,1)`)).rejects.toThrow(/row-level security/);
    await expect(query(`SELECT cancel_permit($1,'probe',$2)`, [permitAtOne, staffAtTwo])).rejects.toThrow(/not found|not_found|Permit/i);
  });
  expect(await unscopedQuery('SELECT status FROM permits WHERE id=$1', [permitAtOne])).toEqual([{ status: 'pending' }]);
  expect(await unscopedQuery("SELECT count(*)::int AS n FROM audit_events WHERE action='probe'")).toEqual([{ n: 0 }]);
});

test('a query with no property fails, and a failed query leaves no role or property on the connection', async () => {
  await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'configuration_error' });
  await expect(withProperty(2, () => query('SELECT 1/0'))).rejects.toThrow();
  for (let i = 0; i < 5; i++) {
    expect(await unscopedQuery(`SELECT current_user AS role, coalesce(current_setting('app.property_id', true), '') AS property`))
      .toEqual([{ role: 'postgres', property: '' }]);
  }
});

test('functions run by the table owner, as from the SQL editor, act only on the current property', async () => {
  // The owner bypasses row level security, so only the functions' own property filters protect other properties.
  // Properties 101 to 103 each hold an active ABC123 permit for guest@example.com and an email due now.
  const client = await db.ownerPool.connect();
  const others = `SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id::text) FROM (SELECT id, status, ends_at FROM permits WHERE property_id<>1
    UNION ALL SELECT id, status, null FROM orders WHERE property_id<>1 UNION ALL SELECT id, status, null FROM notifications WHERE property_id<>1) t`;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.property_id','1',true); UPDATE settings SET capacity=5 WHERE property_id=1");
    const before = (await client.query(others)).rows[0].jsonb_agg;
    const own = (await client.query('SELECT count(*)::int AS n FROM permits p WHERE property_id=1 AND permit_occupies(p.id)')).rows[0].n;
    expect((await client.query('SELECT occupied_count() AS n')).rows[0].n).toBe(own);
    await client.query('SELECT enqueue_due_notifications()');
    expect((await client.query('SELECT property_id FROM claim_notifications(50)')).rows.filter(r => r.property_id !== 1)).toEqual([]);
    const { order_id } = (await client.query(`SELECT * FROM reserve_guest_permit(NULL,'ABC123','Ford',NULL,'guest@example.com',
      'hourly',60,300,300,now(),now()+interval '1 hour',now()+interval '30 minutes',NULL)`)).rows[0];
    await client.query("UPDATE orders SET stripe_session_id='cs_owner_call' WHERE id=$1", [order_id]);
    expect((await client.query("SELECT settle_order($1,'cs_owner_call','pi_owner_call',300) AS outcome", [order_id])).rows[0].outcome)
      .not.toBe('refund_due');
    expect((await client.query(others)).rows[0].jsonb_agg).toEqual(before);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('a failed settings save changes neither the property name nor the lot', async () => {
  const settings = await withProperty(2, getSettings);
  await unscopedQuery("INSERT INTO properties(id,slug,name,timezone) VALUES (9,'no-lot','Before','America/Chicago')");
  await expect(withProperty(9, () => updateSettings({ ...settings, propertyName: 'After' }, 'staff'))).rejects.toThrow('Parking settings are missing.');
  expect(await unscopedQuery('SELECT name FROM properties WHERE id=9')).toEqual([{ name: 'Before' }]);
});
