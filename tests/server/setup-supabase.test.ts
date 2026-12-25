import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startDatabase } from '../db/harness';
import { applyMigrations, connectionOptions, provision } from '../../scripts/setup-supabase';

afterEach(() => vi.unstubAllGlobals());

let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { db = await startDatabase(); }, 120000);
afterAll(async () => { await db?.stop(); }, 30000);

test('setup runs twice without replaying migrations or replacing settings, and protects tracking', async () => {
  const previous = await mkdtemp(join(tmpdir(), 'parking-previous-migrations-'));
  const client = await db.ownerPool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await client.query('CREATE ROLE service_role BYPASSRLS; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;');
    // An older install has only the migrations that existed then, never a later one.
    await cp('supabase/migrations', previous, { recursive: true, filter: (file) => !file.endsWith('.sql') || basename(file) < '0006' });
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
    await client.query("UPDATE properties SET name='Keep this property'");
    const first = (await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows;
    await applyMigrations(client);
    expect((await client.query('SELECT * FROM parking_schema_migrations ORDER BY filename')).rows).toEqual(first);
    expect(first.map(row => row.filename)).toContain('0006_hourly_minutes.sql');
    expect(first.map(row => row.filename)).toContain('0013_brevo_sender.sql');
    // Later migrations may add columns. The old values must be unchanged.
    expect((await client.query('SELECT * FROM orders ORDER BY mode')).rows)
      .toMatchObject(legacy.sort((a, b) => a.mode.localeCompare(b.mode)).map((order) =>
        order.mode === 'hourly' ? { ...order, quantity: 120 } : order));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect((await client.query('SELECT name FROM properties')).rows[0].name).toBe('Keep this property');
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
  const client = await db.ownerPool.connect();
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

test('setup lets in exactly the allowed addresses besides the domain, and clearing the setting closes them again', async () => {
  const client = await db.ownerPool.connect();
  const hook = async (email: string) => (await client.query('SELECT public.hook_staff_signup($1) AS result', [{ user: { email } }])).rows[0].result;
  const refused = { error: { http_code: 403, message: 'Use your @avantstay.com work email.' } };
  try {
    await provision(client, { STAFF_EMAIL_DOMAIN: 'avantstay.com', STAFF_EMAIL_ALLOW: ' Tester@Example.com , second@example.org ' }, () => {});
    expect((await client.query('SELECT allowed_emails FROM signup_policy')).rows).toEqual([{ allowed_emails: ['tester@example.com', 'second@example.org'] }]);
    expect(await hook('staff@avantstay.com')).toEqual({});
    expect(await hook('TESTER@example.com')).toEqual({});
    for (const email of ['other@example.com', 'tester@example.com.evil.test', 'xtester@example.com']) expect(await hook(email)).toEqual(refused);
    await provision(client, { STAFF_EMAIL_DOMAIN: 'avantstay.com' }, () => {});
    expect(await hook('tester@example.com')).toEqual(refused);
    await expect(provision(client, { STAFF_EMAIL_DOMAIN: 'avantstay.com', STAFF_EMAIL_ALLOW: 'not-an-email' }, () => {})).rejects.toThrow('STAFF_EMAIL_ALLOW');
  } finally { client.release(); }
});

test('provisions an empty staff list and updates the domain on every run', async () => {
  const client = await db.ownerPool.connect();
  try {
    await client.query("DELETE FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'");
    await provision(client, { STAFF_EMAIL_DOMAIN: 'AVANTSTAY.COM' }, () => {});
    expect((await client.query('SELECT email_domain FROM signup_policy')).rows).toEqual([{ email_domain: 'avantstay.com' }]);
    await provision(client, {}, () => {});
    expect((await client.query('SELECT email_domain FROM signup_policy')).rows).toEqual([{ email_domain: null }]);
    await expect(provision(client, { STAFF_EMAIL_DOMAIN: '@avantstay.com' }, () => {})).rejects.toThrow('STAFF_EMAIL_DOMAIN');
    expect((await client.query("SELECT 1 FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'")).rowCount).toBe(1);
    expect((await client.query('SELECT * FROM staff')).rows).toHaveLength(0);
  } finally { client.release(); }
});

const staffEnv = {
  STAFF_EMAIL: 'staff@example.com',
  SUPABASE_SECRET_KEY: 'sb_secret_setup_only',
  NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.example.com',
  NEXT_PUBLIC_SITE_URL: 'https://parking.example.com/ignored-path',
};
const staffId = '00000000-0000-4000-8000-000000000001';

test('creates a missing staff login, allow-lists it, and prints a fresh set-password link on every run', async () => {
  const client = await db.ownerPool.connect();
  const messages: string[] = [];
  const calls: string[] = [];
  let links = 0;
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    const path = new URL(input).pathname;
    calls.push(path);
    expect(input.origin).toBe(staffEnv.NEXT_PUBLIC_SUPABASE_URL);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('apikey')).toBe(staffEnv.SUPABASE_SECRET_KEY);
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${staffEnv.SUPABASE_SECRET_KEY}`);
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    if (path === '/auth/v1/admin/users') {
      expect(JSON.parse(String(init.body))).toEqual({ email: staffEnv.STAFF_EMAIL, email_confirm: true });
      await client.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [staffId, staffEnv.STAFF_EMAIL]);
      return Response.json({ id: staffId, email: staffEnv.STAFF_EMAIL }, { status: 201 });
    }
    expect(path).toBe('/auth/v1/admin/generate_link');
    expect(JSON.parse(String(init.body))).toEqual({ type: 'recovery', email: staffEnv.STAFF_EMAIL });
    return Response.json({ id: staffId, email: staffEnv.STAFF_EMAIL, hashed_token: `hash+/=?${++links}` });
  });
  try {
    // The real setup connection has no property set, unlike the test harness default.
    await client.query("SELECT set_config('app.property_id', '', false)");
    await provision(client, staffEnv, message => messages.push(message));
    await provision(client, staffEnv, message => messages.push(message));
    expect(calls).toEqual(['/auth/v1/admin/users', '/auth/v1/admin/generate_link', '/auth/v1/admin/generate_link']);
    expect((await client.query('SELECT user_id,email,property_id FROM staff')).rows)
      .toEqual([{ user_id: staffId, email: staffEnv.STAFF_EMAIL, property_id: 1 }]);
    await expect(provision(client, { ...staffEnv, STAFF_PROPERTY: 'no-such-hotel' }, () => {}))
      .rejects.toThrow('No property has the address name "no-such-hotel"');
    await client.query("INSERT INTO properties(id,slug,name,timezone) VALUES (7,'second','Second','America/Chicago')");
    await expect(provision(client, { ...staffEnv, STAFF_PROPERTY: 'second' }, () => {}))
      .rejects.toThrow('already works at another property');
    expect((await client.query('SELECT property_id FROM staff')).rows).toEqual([{ property_id: 1 }]);
    await client.query('DELETE FROM properties WHERE id=7');
    const output = messages.join('\n');
    expect(output).toContain('https://parking.example.com/staff/set-password?token_hash=hash%2B%2F%3D%3F1');
    expect(output).toContain('https://parking.example.com/staff/set-password?token_hash=hash%2B%2F%3D%3F2');
    // The cron-skipped line also mentions db:setup, so require the rerun hint on a line about the link.
    expect(output.split('\n').some(line => /link/i.test(line) && /npm run db:setup/.test(line))).toBe(true);
    expect(output).not.toContain(staffEnv.SUPABASE_SECRET_KEY);
    await expect(provision(client, {}, () => {})).resolves.toBeUndefined();
  } finally { await client.query('RESET app.property_id'); client.release(); }
});

test.each([
  ['create staff login', 'missing@example.com', 403, { message: staffEnv.SUPABASE_SECRET_KEY }],
  ['make set-password link', staffEnv.STAFF_EMAIL, 500, { token: 'private-token', message: staffEnv.SUPABASE_SECRET_KEY }],
  ['create staff login', 'missing@example.com', 200, { id: 'invalid' }],
  ['make set-password link', staffEnv.STAFF_EMAIL, 200, { properties: { hashed_token: 'private-token' } }],
])('reports %s failures safely (HTTP %s, status %s)', async (step, email, status, body) => {
  const client = await db.ownerPool.connect();
  try {
    const messages: string[] = [];
    vi.stubGlobal('fetch', async () => Response.json(body, { status }));
    const error = await provision(client, { ...staffEnv, STAFF_EMAIL: email }, message => messages.push(message))
      .then(() => new Error('Expected setup to fail'), (reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain(`Could not ${step}`);
    expect(error?.message).toContain(`HTTP ${status}`);
    expect([error?.message, ...messages].join('\n')).not.toContain(staffEnv.SUPABASE_SECRET_KEY);
    expect([error?.message, ...messages].join('\n')).not.toContain('private-token');
  } finally { client.release(); }
});

test('missing setup secret gives its dashboard location before calling Auth', async () => {
  const client = await db.ownerPool.connect();
  try {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(provision(client, { ...staffEnv, SUPABASE_SECRET_KEY: '' }, () => {}))
      .rejects.toThrow('Set SUPABASE_SECRET_KEY from Supabase Dashboard > Project Settings > API Keys');
    expect(fetch).not.toHaveBeenCalled();
  } finally { client.release(); }
});


test('CLI exits nonzero with staff instructions and never reports setup complete', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'parking-setup-cli-'));
  try {
    await cp(join(process.cwd(), 'supabase'), join(directory, 'supabase'), { recursive: true });
    await db.ownerPool.query('DELETE FROM staff');
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    for (const [email, message] of [['missing@example.com', 'Set SUPABASE_SECRET_KEY']]) {
      await expect(promisify(execFile)(process.execPath, ['--require', join(process.cwd(), 'scripts/local-runtime.cjs'), '--import', loader, join(process.cwd(), 'scripts/setup-supabase.ts')], {
        cwd: directory,
        windowsHide: true,
        env: { ...process.env, SUPABASE_SECRET_KEY: '', STAFF_EMAIL: email, DATABASE_URL_DIRECT: `postgres://postgres:test-only@127.0.0.1:${db.ownerPool.options.port}/postgres` },
      })).rejects.toMatchObject({
        code: 1,
        stdout: expect.not.stringContaining('Database setup complete.'),
        stderr: expect.stringContaining(message),
      });
    }
    expect((await db.ownerPool.query("SELECT 1 FROM parking_schema_migrations WHERE filename='0003_staff_notifications.sql'")).rowCount).toBe(1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.each(['aws-2-us-east-1.pooler.supabase.com:5432', 'aws-2-us-east-1.pooler.supabase.com:6543', 'db.example-ref.supabase.co:5432'])('trusts the Supabase root for %s without an override', (host) => {
  const { ssl } = connectionOptions({ DATABASE_URL: `postgres://user:password@${host}/postgres`, DATABASE_CA_CERT: '' });
  expect(ssl).toMatchObject({ rejectUnauthorized: true });
  expect(new X509Certificate(ssl ? ssl.ca ?? '' : '').subject.split('\n')).toContain('CN=Supabase Root 2021 CA');
});

test('selects TLS for the database host in the URL query', () => {
  const { ssl } = connectionOptions({ DATABASE_URL: 'postgres://user:password@localhost/postgres?host=db.example-ref.supabase.co' });
  expect(ssl).toMatchObject({ rejectUnauthorized: true });
  expect(new X509Certificate(ssl ? ssl.ca ?? '' : '').subject.split('\n')).toContain('CN=Supabase Root 2021 CA');
});

test('direct URL takes precedence and the Supabase CA override wins despite URL SSL flags', () => {
  const options = connectionOptions({ DATABASE_URL: 'postgres://localhost/ignored', DATABASE_URL_DIRECT: 'postgres://user:password@db.example-ref.supabase.co/postgres?sslmode=no-verify', DATABASE_CA_CERT: 'line1\\nline2' });
  expect(options.ssl).toEqual({ rejectUnauthorized: true, ca: 'line1\nline2' });
  expect(new URL(options.connectionString).hostname).toBe('db.example-ref.supabase.co');
  expect(new URL(options.connectionString).searchParams.has('sslmode')).toBe(false);
});

test.each(['db.example.com', 'db.supabase.com.example.com', 'db.notsupabase.co'])('uses Node trust for %s', (host) => {
  const { ssl, connectionString } = connectionOptions({ DATABASE_URL: `postgres://user:password@${host}/postgres?sslrootcert=unused.pem` });
  expect(ssl).toMatchObject({ rejectUnauthorized: true, ca: undefined });
  expect(new URL(connectionString).searchParams.has('sslrootcert')).toBe(false);
});

test.each(['localhost', '127.0.0.1', '[::1]'])('disables TLS for %s even with a CA override', (host) => {
  const { ssl } = connectionOptions({ DATABASE_URL: `postgres://user:password@${host}/postgres?sslmode=require`, DATABASE_CA_CERT: 'line1\\nline2' });
  expect(ssl).toBe(false);
});
