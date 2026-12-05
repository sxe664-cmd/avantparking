import { afterAll, beforeAll, expect, test } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDatabase } from '../db/harness';
import { applyMigrations, connectionOptions, provision } from '../../scripts/setup-supabase';

let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { db = await startDatabase(); }, 120000);
afterAll(async () => { await db?.stop(); }, 30000);

test('setup runs twice without replaying migrations or replacing settings, and protects tracking', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE ROLE anon; CREATE ROLE authenticated;');
    await applyMigrations(client);
    await client.query("UPDATE settings SET property_name='Keep this property'");
    const first = (await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows;
    await applyMigrations(client);
    expect((await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows).toEqual(first);
    expect(first.map(row => row.filename)).toContain('0001_init.sql');
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect((await client.query('SELECT property_name FROM settings')).rows[0].property_name).toBe('Keep this property');
    expect((await client.query("SELECT relrowsecurity FROM pg_class WHERE oid='parking_schema_migrations'::regclass")).rows[0].relrowsecurity).toBe(true);
    for (const role of ['anon', 'authenticated']) {
      expect((await client.query("SELECT has_table_privilege($1,'parking_schema_migrations','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
    }
  } finally { client.release(); }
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

test('staff provisioning converges and a missing user gets exact dashboard instructions', async () => {
  const client = await db.pool.connect();
  const messages: string[] = [];
  try {
    await client.query('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);');
    const env = { STAFF_EMAIL: 'staff@example.com' };
    await provision(client, env, message => messages.push(message));
    expect(messages.join('\n')).toContain('Authentication > Users > Add user');
    expect(messages.join('\n')).toContain('disable Allow new users to sign up');
    await client.query("INSERT INTO auth.users VALUES ('00000000-0000-0000-0000-000000000001','staff@example.com')");
    await provision(client, env, () => {});
    await provision(client, env, () => {});
    expect((await client.query('SELECT email FROM staff')).rows).toEqual([{ email: 'staff@example.com' }]);
  } finally { client.release(); }
});

test('direct URL takes precedence and remote TLS verifies the supplied CA despite URL SSL flags', () => {
  const options = connectionOptions({ DATABASE_URL: 'postgres://localhost/ignored', DATABASE_URL_DIRECT: 'postgres://user:password@db.example.com/postgres?sslmode=no-verify', DATABASE_CA_CERT: 'line1\\nline2' });
  expect(options.ssl).toEqual({ rejectUnauthorized: true, ca: 'line1\nline2' });
  expect(new URL(options.connectionString).hostname).toBe('db.example.com');
  expect(new URL(options.connectionString).searchParams.has('sslmode')).toBe(false);
});
