import { afterAll, beforeAll, expect, test } from 'vitest';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startDatabase } from '../db/harness';
import { applyMigrations, connectionOptions, provision } from '../../scripts/setup-supabase';

let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { db = await startDatabase(); }, 120000);
afterAll(async () => { await db?.stop(); }, 30000);

test('setup runs twice without replaying migrations or replacing settings, and protects tracking', async () => {
  const previous = await mkdtemp(join(tmpdir(), 'parking-previous-migrations-'));
  const client = await db.pool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE ROLE anon; CREATE ROLE authenticated;');
    await client.query('CREATE ROLE service_role BYPASSRLS; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;');
    await cp('supabase/migrations', previous, { recursive: true, filter: (file) => !file.endsWith('0006_hourly_minutes.sql') });
    await applyMigrations(client, previous);
    const legacy = (await client.query(`
      WITH permits_to_seed AS (
        INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at)
        VALUES ('101','OLDHOUR','','','old@example.com','hourly','active','online',now(),now()+interval '2 hours'),
          ('102','OLDNIGHT','','','old@example.com','overnight','active','online',now(),now()+interval '2 days')
        RETURNING id,mode,ends_at
      )
      INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at)
      SELECT id,'initial','stripe',2,mode,300,600,ends_at,'paid',now() FROM permits_to_seed
      RETURNING *`)).rows;
    await applyMigrations(client);
    await client.query("UPDATE settings SET property_name='Keep this property'");
    const first = (await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows;
    await applyMigrations(client);
    expect((await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows).toEqual(first);
    expect(first.map(row => row.filename)).toContain('0006_hourly_minutes.sql');
    expect((await client.query('SELECT * FROM orders ORDER BY mode')).rows)
      .toEqual(legacy.sort((a, b) => a.mode.localeCompare(b.mode)).map((order) =>
        order.mode === 'hourly' ? { ...order, quantity: 120 } : order));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect((await client.query('SELECT property_name FROM settings')).rows[0].property_name).toBe('Keep this property');
    expect((await client.query("SELECT relrowsecurity FROM pg_class WHERE oid='parking_schema_migrations'::regclass")).rows[0].relrowsecurity).toBe(true);
    for (const role of ['anon', 'authenticated']) {
      expect((await client.query("SELECT has_table_privilege($1,'parking_schema_migrations','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
    }
    expect((await client.query(`SELECT pg_get_userbyid(relowner) = current_user AS owned_by_app_role,
      has_table_privilege(current_user, oid, 'SELECT') AS owner_can_read,
      has_table_privilege('service_role', oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS service_role_allowed
      FROM pg_class WHERE oid='mail_account'::regclass`)).rows[0]).toEqual({
      owned_by_app_role: true, owner_can_read: true, service_role_allowed: false,
    });
  } finally { client.release(); await rm(previous, { recursive: true, force: true }); }
});

test('a failed migration rolls back both its changes and tracking row and can be retried', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'parking-migrations-'));
  const client = await db.pool.connect();
  try {
    await writeFile(join(directory, '9999_retry.sql'), 'BEGIN; CREATE TABLE setup_probe(id int); SELECT missing_setup_function(); COMMIT;');
    await expect(applyMigrations(client, directory)).rejects.toThrow();
    expect((await client.query("SELECT to_regclass('setup_probe') AS name")).rows[0].name).toBeNull();
    expect((await client.query("SELECT 1 FROM parking_schema_migrations WHERE filename='9999_retry.sql'")).rowCount).toBe(0);
    await writeFile(join(directory, '9999_retry.sql'), 'BEGIN; CREATE TABLE setup_probe(id int); INSERT INTO setup_probe VALUES (1); COMMIT;');
    await applyMigrations(client, directory);
    await applyMigrations(client, directory);
    expect((await client.query('SELECT * FROM setup_probe')).rows).toEqual([{ id: 1 }]);
  } finally { client.release(); await rm(directory, { recursive: true, force: true }); }
});

test('missing staff configuration fails only after migrations have committed', async () => {
  const client = await db.pool.connect();
  try {
    await client.query("DELETE FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'");
    await expect(provision(client, {}, () => {})).rejects.toThrow('staff allow-list is empty. Set STAFF_EMAIL');
    expect((await client.query("SELECT 1 FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'")).rowCount).toBe(1);
    expect((await client.query('SELECT * FROM staff')).rows).toHaveLength(0);
  } finally { client.release(); }
});

test('staff provisioning converges and a missing user gets exact dashboard instructions', async () => {
  const client = await db.pool.connect();
  const messages: string[] = [];
  try {
    await client.query('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);');
    const env = { STAFF_EMAIL: 'staff@example.com' };
    await expect(provision(client, env, message => messages.push(message))).rejects.toThrow('Authentication > Users > Add user');
    expect(messages).not.toContain('Database setup complete.');
    expect((await client.query('SELECT * FROM staff')).rows).toHaveLength(0);
    await client.query("INSERT INTO auth.users VALUES ('00000000-0000-0000-0000-000000000001','staff@example.com')");
    await provision(client, env, () => {});
    await provision(client, env, () => {});
    expect((await client.query('SELECT email FROM staff')).rows).toEqual([{ email: 'staff@example.com' }]);
    await expect(provision(client, {}, () => {})).resolves.toBeUndefined();
    await expect(provision(client, { STAFF_EMAIL: 'missing@example.com' }, () => {})).rejects.toThrow('no matching Auth user');
  } finally { client.release(); }
});

test('CLI exits nonzero with staff instructions and never reports setup complete', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'parking-setup-cli-'));
  try {
    await cp(join(process.cwd(), 'supabase'), join(directory, 'supabase'), { recursive: true });
    await db.pool.query('DELETE FROM staff');
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    for (const [email, message] of [['', 'staff allow-list is empty'], ['missing@example.com', 'no matching Auth user']]) {
      await expect(promisify(execFile)(process.execPath, ['--require', join(process.cwd(), 'scripts/local-runtime.cjs'), '--import', loader, join(process.cwd(), 'scripts/setup-supabase.ts')], {
        cwd: directory,
        windowsHide: true,
        env: { ...process.env, STAFF_EMAIL: email, DATABASE_URL_DIRECT: `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres` },
      })).rejects.toMatchObject({
        code: 1,
        stdout: expect.not.stringContaining('Database setup complete.'),
        stderr: expect.stringContaining(message),
      });
    }
    expect((await db.pool.query("SELECT 1 FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'")).rowCount).toBe(1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('direct URL takes precedence and remote TLS verifies the supplied CA despite URL SSL flags', () => {
  const options = connectionOptions({ DATABASE_URL: 'postgres://localhost/ignored', DATABASE_URL_DIRECT: 'postgres://user:password@db.example.com/postgres?sslmode=no-verify', DATABASE_CA_CERT: 'line1\\nline2' });
  expect(options.ssl).toEqual({ rejectUnauthorized: true, ca: 'line1\nline2' });
  expect(new URL(options.connectionString).hostname).toBe('db.example.com');
  expect(new URL(options.connectionString).searchParams.has('sslmode')).toBe(false);
});
