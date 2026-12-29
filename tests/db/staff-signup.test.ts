import { afterAll, beforeAll, expect, test } from 'vitest';
import { startDatabase } from './harness';
import { readdir, readFile } from 'node:fs/promises';
import { runMigration } from '../../scripts/setup-supabase';
import { addProperty } from '../../scripts/add-property';

let db: Awaited<ReturnType<typeof startDatabase>>;
const signupMigration = '0022_staff_signup.sql';
beforeAll(async () => {
  db = await startDatabase(signupMigration);
  await db.ownerPool.query('CREATE ROLE supabase_auth_admin NOLOGIN');
  const client = await db.ownerPool.connect();
  try {
    await client.query('BEGIN');
    const directory = 'supabase/migrations';
    const remaining = (await readdir(directory)).filter(file => file.endsWith('.sql') && file >= signupMigration).sort();
    for (const file of remaining) {
      await runMigration(client, await readFile(`${directory}/${file}`, 'utf8'));
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
afterAll(async () => { await db?.stop(); });

async function hook(email: string) {
  const { rows } = await db.ownerPool.query('SELECT public.hook_staff_signup($1) AS result', [{ user: { email } }]);
  return rows[0].result;
}

test('signup hook allows only the configured email domain, ignoring case and refusing lookalikes', async () => {
  await db.ownerPool.query("UPDATE signup_policy SET email_domain='avantstay.com'");
  expect(await hook('staff@AVANTSTAY.COM')).toEqual({});
  for (const email of ['staff@example.com', 'user@avantstay.com.evil.test', 'user@evilavantstay.com']) {
    expect(await hook(email)).toEqual({ error: { http_code: 403, message: 'Use your @avantstay.com work email.' } });
  }
  await db.ownerPool.query('UPDATE signup_policy SET email_domain=NULL');
  expect(await hook('staff@example.com')).toEqual({});
});

test('the signup hook is read-only and the Auth hook role can read the policy but browser roles cannot', async () => {
  const { rows } = await db.ownerPool.query("SELECT provolatile FROM pg_proc WHERE oid='public.hook_staff_signup(jsonb)'::regprocedure");
  expect(rows).toEqual([{ provolatile: 's' }]);
  const client = await db.ownerPool.connect();
  try {
    await client.query("BEGIN; UPDATE signup_policy SET email_domain='avantstay.com'; SET LOCAL ROLE supabase_auth_admin");
    expect((await client.query("SELECT hook_staff_signup('{\"user\":{\"email\":\"staff@example.com\"}}') AS result")).rows).toEqual([{ result: { error: { http_code: 403, message: 'Use your @avantstay.com work email.' } } }]);
    await expect(client.query("UPDATE signup_policy SET email_domain='example.com'")).rejects.toThrow(/permission denied/);
  } finally { await client.query('ROLLBACK'); client.release(); }
  for (const role of ['anon', 'authenticated']) {
    expect((await db.ownerPool.query(`SELECT has_function_privilege($1,'public.hook_staff_signup(jsonb)','EXECUTE') AS execute, has_table_privilege($1,'public.signup_policy','SELECT') AS read`, [role])).rows[0]).toEqual({ execute: false, read: false });
  }
});

test('adding a property leaves its settings uninitialized and rerunning preserves it', async () => {
  const input = { slug: 'new-hotel', name: 'New Hotel', timezone: 'America/Chicago' };
  expect(await addProperty(db.ownerPool, input)).toBe('created');
  expect(await addProperty(db.ownerPool, input)).toBe('unchanged');
  await expect(addProperty(db.ownerPool, { ...input, name: 'Different Hotel' })).rejects.toThrow('already exists');
  expect((await db.ownerPool.query(`SELECT p.slug,p.name,p.timezone,s.id AS settings_id FROM properties p LEFT JOIN settings s ON s.property_id=p.id WHERE p.slug=$1`, [input.slug])).rows)
    .toEqual([{ ...input, settings_id: null }]);
});

test('scoped first-time settings use property timezone and defaults without overwriting a saved lot', async () => {
  const property = { slug: 'first-lot', name: 'First Lot', timezone: 'America/Denver' };
  await addProperty(db.ownerPool, property);
  const { rows: [{ id }] } = await db.ownerPool.query('SELECT id FROM properties WHERE slug=$1', [property.slug]);
  const client = await db.ownerPool.connect();
  try {
    await client.query('BEGIN; SET LOCAL ROLE parking_app');
    await client.query("SELECT set_config('app.property_id',$1,true)", [String(id)]);
    const initialize = `INSERT INTO settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone)
      SELECT id,id,$1,300,2000,timezone FROM properties WHERE id=current_property_id() ON CONFLICT (property_id) DO NOTHING`;
    await client.query(initialize, [12]);
    await client.query(initialize, [99]);
    expect((await client.query(`SELECT capacity,hourly_rate_cents,nightly_rate_cents,hourly_max_hours,overnight_durations,timezone,reminder_minutes FROM settings`)).rows)
      .toEqual([{ capacity: 12, hourly_rate_cents: 300, nightly_rate_cents: 2000, hourly_max_hours: 12, overnight_durations: [1,2,3,4,5,7], timezone: 'America/Denver', reminder_minutes: 30 }]);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('the migrated settings table has no checkout time column', async () => {
  const { rows } = await db.ownerPool.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings'`);
  expect(rows).toContainEqual({ column_name: 'timezone' });
  expect(rows).not.toContainEqual({ column_name: 'checkout_time' });
});


test('adding and replacing a logo is idempotent and preserves existing property details', async () => {
  const logo = { bytes: Buffer.from([137,80,78,71,13,10,26,10]), type: 'image/png' };
  const input = { slug: 'branded-hotel', name: 'Branded Hotel', timezone: 'UTC', logo };
  expect(await addProperty(db.ownerPool, input)).toBe('created');
  expect(await addProperty(db.ownerPool, input)).toBe('unchanged');
  const replacement = { bytes: Buffer.from([255,216,255,224]), type: 'image/jpeg' };
  expect(await addProperty(db.ownerPool, { ...input, name: 'Ignored', timezone: 'America/Chicago', logo: replacement })).toBe('unchanged');
  expect(await addProperty(db.ownerPool, { ...input, logo: replacement })).toBe('unchanged');
  expect((await db.ownerPool.query('SELECT name,timezone,logo,logo_type FROM properties WHERE slug=$1', [input.slug])).rows)
    .toEqual([{ name: input.name, timezone: input.timezone, logo: replacement.bytes, logo_type: replacement.type }]);
  expect(await addProperty(db.ownerPool, { slug: input.slug, name: input.name, timezone: input.timezone })).toBe('unchanged');
  expect((await db.ownerPool.query('SELECT logo FROM properties WHERE slug=$1', [input.slug])).rows[0].logo).toEqual(replacement.bytes);
});
