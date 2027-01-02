import { afterAll, beforeAll, expect, test } from 'vitest';
import { startDatabase } from './harness';
import { readdir, readFile } from 'node:fs/promises';
import { runMigration } from '../../scripts/setup-supabase';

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

test('the migrated settings table has no checkout time column', async () => {
  const { rows } = await db.ownerPool.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings'`);
  expect(rows).toContainEqual({ column_name: 'timezone' });
  expect(rows).not.toContainEqual({ column_name: 'checkout_time' });
});


