import { afterAll, beforeAll, expect, test } from 'vitest';
import { applyMigrations } from '../../scripts/setup-supabase';
import { startDatabase } from './harness';

// The browser holds the Supabase anon key, so whatever anon or authenticated can reach is public.
let db: Awaited<ReturnType<typeof startDatabase>>;

beforeAll(async () => {
  db = await startDatabase('0001_init.sql');
  await db.pool.query('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email text)');
  // Supabase grants both roles everything on each new object in public. Migrations must take it back.
  await db.pool.query(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;`);
  const client = await db.pool.connect();
  try { await applyMigrations(client); } finally { client.release(); }
});
afterAll(async () => { if (db) await db.stop(); });

test('deleting an auth user preserves staff and permit and refund history', async () => {
  const staffId = '00000000-0000-0000-0000-000000000001';
  await db.pool.query("INSERT INTO auth.users VALUES($1,'staff@example.com')", [staffId]);
  await db.pool.query("INSERT INTO staff VALUES($1,'staff@example.com')", [staffId]);
  const { rows: [created] } = await db.pool.query(`SELECT create_staff_permit('101','STAFF1','Ford','Blue',
    'guest@example.com','hourly','manual',60,300,now(),now()+interval '1 hour',300,$1) AS id`, [staffId]);
  await db.pool.query(`SELECT request_refund(id,100,'Test refund',$1) FROM orders WHERE permit_id=$2`, [staffId, created.id]);
  await db.pool.query('DELETE FROM auth.users WHERE id=$1', [staffId]);
  expect((await db.pool.query('SELECT * FROM auth.users')).rows).toEqual([]);
  expect((await db.pool.query('SELECT user_id FROM staff')).rows).toEqual([{ user_id: staffId }]);
  expect((await db.pool.query('SELECT created_by FROM permits WHERE id=$1', [created.id])).rows).toEqual([{ created_by: staffId }]);
  expect((await db.pool.query('SELECT staff_id FROM refunds')).rows).toEqual([{ staff_id: staffId }]);
});

test('every table has row level security', async () => {
  const { rows } = await db.pool.query(`SELECT relname FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND NOT relrowsecurity`);
  expect(rows).toEqual([]);
});

test('the public Supabase roles can reach no table, view, sequence or function', async () => {
  const { rows } = await db.pool.query(`SELECT role, object FROM unnest(ARRAY['anon','authenticated']) role, (
      SELECT oid::regclass::text AS object, oid, relkind::text AS kind FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','S')
      UNION ALL
      SELECT oid::regprocedure::text, oid, 'function' FROM pg_proc WHERE pronamespace='public'::regnamespace
    ) o
    WHERE CASE o.kind
      WHEN 'function' THEN has_function_privilege(role, o.oid, 'EXECUTE')
      WHEN 'S' THEN has_sequence_privilege(role, o.oid, 'USAGE,SELECT,UPDATE')
      ELSE has_table_privilege(role, o.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    END ORDER BY 1, 2`);
  expect(rows).toEqual([]);
});
