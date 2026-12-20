import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { query, unscopedQuery, withProperty } from '../../lib/db';
import { startDatabase } from './harness';

// Runs the app's own query() path (parking_app with row level security) against two properties.
let db: Awaited<ReturnType<typeof startDatabase>>;
let permitAtOne: string;

beforeAll(async () => {
  db = await startDatabase();
  vi.stubEnv('DATABASE_URL', `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
  await db.pool.query(`INSERT INTO properties(slug,name,timezone) VALUES ('second','Second','America/New_York');
    INSERT INTO settings SELECT (jsonb_populate_record(s, '{"id":2,"property_id":2,"capacity":1}')).* FROM settings s WHERE property_id=1;
    UPDATE settings SET capacity=1 WHERE property_id=1`);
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
  expect(await unscopedQuery('SELECT property_id, count(*)::int AS n FROM permits GROUP BY 1 ORDER BY 1'))
    .toEqual([{ propertyId: 1, n: 1 }, { propertyId: 2, n: 1 }]);
});

test("a property cannot write a row into another property or act on another property's permit", async () => {
  await withProperty(2, async () => {
    await expect(query(`INSERT INTO audit_events(permit_id, event, detail) VALUES ($1,'probe','{}') `, [permitAtOne]))
      .rejects.toThrow();
    await expect(query(`INSERT INTO settings(id,property_id) VALUES (1,1)`)).rejects.toThrow(/row-level security/);
    await expect(query(`SELECT cancel_permit($1,'probe',NULL)`, [permitAtOne])).rejects.toThrow();
  });
  expect(await unscopedQuery('SELECT status FROM permits WHERE id=$1', [permitAtOne])).toEqual([{ status: 'pending' }]);
});

test('a query with no property fails, and a failed query leaves no role or property on the connection', async () => {
  await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'configuration_error' });
  await expect(withProperty(2, () => query('SELECT 1/0'))).rejects.toThrow();
  for (let i = 0; i < 5; i++) {
    expect(await unscopedQuery(`SELECT current_user AS role, coalesce(current_setting('app.property_id', true), '') AS property`))
      .toEqual([{ role: 'postgres', property: '' }]);
  }
});
