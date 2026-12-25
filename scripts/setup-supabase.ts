import Stripe from "stripe";
import { accountEncryptionKey, encryptAccountSecret, decryptAccountSecret } from "../lib/server/account-cipher";
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, type ClientBase } from 'pg';
import { z } from 'zod';
import { databaseConnectionOptions } from '../lib/database-tls';
import { staffEmailAllow, staffEmailDomain } from '../lib/server/staff-email-domain';

export async function applyMigrations(client: ClientBase, directory = join(process.cwd(), 'supabase/migrations')) {
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    await client.query('BEGIN');
    try {
      await client.query("SELECT pg_advisory_xact_lock(726193401)");
      await client.query(`CREATE TABLE IF NOT EXISTS public.parking_schema_migrations (
        filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE public.parking_schema_migrations ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON public.parking_schema_migrations FROM PUBLIC;`);
      for (const role of ['anon', 'authenticated']) {
        if ((await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) {
          await client.query(`REVOKE ALL ON public.parking_schema_migrations FROM ${role}`);
        }
      }
      const applied = await client.query('SELECT 1 FROM public.parking_schema_migrations WHERE filename=$1', [file]);
      if (!applied.rowCount) {
        const sql = await readFile(join(directory, file), 'utf8');
        await runMigration(client, sql);
        await client.query('INSERT INTO public.parking_schema_migrations(filename) VALUES ($1)', [file]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Runs one migration file inside the caller's transaction. Files wrap themselves in BEGIN and COMMIT, which are
 * removed; the rest runs through PL/pgSQL EXECUTE, where Postgres itself refuses any other transaction control,
 * so no file can commit part of itself. Call it inside a transaction.
 * EXECUTE also refuses SELECT ... INTO a table; write CREATE TABLE ... AS instead.
 */
export async function runMigration(client: ClientBase, sql: string) {
  const body = sql.replace(/^\s*BEGIN\s*;/i, '').replace(/COMMIT\s*;\s*$/i, '');
  await client.query('CREATE FUNCTION pg_temp.parking_run_migration(body text) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN EXECUTE body; END $f$');
  await client.query('SELECT pg_temp.parking_run_migration($1)', [body]);
  await client.query('DROP FUNCTION pg_temp.parking_run_migration(text)');
}

export function stripeAccountClient(secretKey: string, env: Readonly<Record<string, string | undefined>>) {
  if (!/^(sk|rk)_(test|live)_\S+$/.test(secretKey)) throw new TypeError("Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again.");
  const base = env.STRIPE_API_BASE;
  if (base && /^(sk|rk)_live_/.test(secretKey)) throw new Error("Live payments cannot use a test payment server.");
  const url = base ? new URL(base) : null;
  if (url && (!["http:", "https:"].includes(url.protocol) || !["/", "/v1", "/v1/"].includes(url.pathname) || url.search || url.hash || url.username || url.password)) throw new Error("The test payment server address is invalid.");
  return new Stripe(secretKey, { timeout: 5000, maxNetworkRetries: 0, httpClient: Stripe.createFetchHttpClient(),
    ...(url ? { host: url.hostname, port: url.port, protocol: url.protocol === "http:" ? "http" as const : "https" as const } : {}) });
}

export async function verifyStripeAccount(secretKey: string, env: Readonly<Record<string, string | undefined>>) {
  return stripeAccountClient(secretKey, env).accounts.retrieve(null);
}

/** Bootstrap only the legacy property's credential; never replace a saved account. */
export async function seedStripeAccount(client: ClientBase, env: Readonly<Record<string, string | undefined>>, log: (message: string) => void = console.log) {
  if (!env.STRIPE_SECRET_KEY) return;
  const existing = await client.query("SELECT secret_key_ciphertext FROM public.stripe_accounts WHERE property_id=1");
  if (existing.rows.length) {
    const savedKey = env.MAIL_SECRET_KEY ? decryptAccountSecret(existing.rows[0].secret_key_ciphertext, "stripe:1:secret-key", accountEncryptionKey(env.MAIL_SECRET_KEY)) : null;
    // Staff own the key once it is saved, so setup never overwrites it; a new key goes in through Settings.
    if (savedKey !== env.STRIPE_SECRET_KEY.trim()) log("Property 1 keeps the Stripe key saved in its Settings. To change it, paste the new key there.");
    return;
  }
  if (!/^(sk|rk)_(test|live)_.+/.test(env.STRIPE_SECRET_KEY) || !env.MAIL_SECRET_KEY || env.MAIL_SECRET_KEY.trim().length < 32) {
    throw new Error("Payment setup needs a valid Stripe key and account encryption secret.");
  }
  let verified: Stripe.Account;
  try { verified = await verifyStripeAccount(env.STRIPE_SECRET_KEY.trim(), env); }
  catch { throw new StaffSetupError("Stripe could not verify the payment key. Check the secret key in your Stripe dashboard and try setup again."); }
  const ciphertext = encryptAccountSecret(env.STRIPE_SECRET_KEY.trim(), "stripe:1:secret-key", accountEncryptionKey(env.MAIL_SECRET_KEY));
  await client.query(`WITH saved AS (
    INSERT INTO public.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,charges_enabled,details_reason)
    VALUES (1,$1,$2,$3,$4,$5) ON CONFLICT (property_id) DO NOTHING RETURNING property_id
  ) INSERT INTO public.audit_events(property_id,permit_id,actor,action)
    SELECT property_id,NULL,'system','stripe_account_saved' FROM saved`,
  [ciphertext, /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY.trim()), verified.id, verified.charges_enabled === true, verified.requirements?.disabled_reason ?? null]);
}

export class StaffSetupError extends Error {}

export async function provision(client: ClientBase, env: Readonly<Record<string, string | undefined>> = process.env, log = console.log) {
  let domain: string | null;
  let allowed: string[];
  try { domain = staffEmailDomain(env.STAFF_EMAIL_DOMAIN); allowed = staffEmailAllow(env.STAFF_EMAIL_ALLOW); } catch (error) {
    throw new StaffSetupError((error as Error).message);
  }
  await applyMigrations(client);
  await seedStripeAccount(client, env, log);
  await client.query('UPDATE public.signup_policy SET email_domain = $1, allowed_emails = $2', [domain, allowed]);
  if (env.STAFF_EMAIL) {
    if (domain && !env.STAFF_EMAIL.toLowerCase().endsWith('@' + domain)) {
      throw new StaffSetupError('STAFF_EMAIL must use @' + domain + '.');
    }
    if (!env.SUPABASE_SECRET_KEY?.trim()) {
      throw new StaffSetupError('Set SUPABASE_SECRET_KEY from Supabase Dashboard > Project Settings > API Keys. Use a secret key (sb_secret_...) or the legacy service_role key. It is used only during setup.');
    }
    if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SITE_URL) {
      throw new StaffSetupError('Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SITE_URL before creating the staff set-password link.');
    }
    const admin = async <T>(path: string, body: object, schema: z.ZodType<T>, step: string): Promise<T> => {
      let response: Response;
      try {
        response = await fetch(new URL(`/auth/v1/admin/${path}`, env.NEXT_PUBLIC_SUPABASE_URL), {
          method: 'POST',
          headers: { apikey: env.SUPABASE_SECRET_KEY!, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new StaffSetupError(`Could not ${step}: Supabase Auth could not be reached. Check the project URL and network connection.`);
      }
      if (!response.ok) throw new StaffSetupError(`Could not ${step}: Supabase Auth returned HTTP ${response.status}. Check SUPABASE_SECRET_KEY in Project Settings > API Keys.`);
      const parsed = schema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw new StaffSetupError(`Could not ${step}: Supabase Auth returned an invalid response (HTTP ${response.status}).`);
      return parsed.data;
    };
    const users = await client.query('SELECT id, email FROM auth.users WHERE lower(email)=lower($1)', [env.STAFF_EMAIL]);
    const user = users.rows[0] ?? await admin('users', { email: env.STAFF_EMAIL, email_confirm: true },
      z.object({ id: z.uuid(), email: z.email() }), 'create staff login');
    // The recovery script can still provision legacy staff and recover existing accounts.
    const slug = env.STAFF_PROPERTY?.trim() || 'sense28';
    const [property] = (await client.query('SELECT id FROM public.properties WHERE slug=$1', [slug])).rows;
    if (!property) throw new StaffSetupError(`No property has the address name "${slug}". Set STAFF_PROPERTY to an existing property's address name.`);
    // An account belongs to one property; setup never moves it silently to another.
    const staffed = await client.query(`INSERT INTO public.staff(user_id,email,property_id) VALUES ($1,$2,$3)
      ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email WHERE staff.property_id=EXCLUDED.property_id`,
    [user.id, user.email, property.id]);
    if (!staffed.rowCount) throw new StaffSetupError(`${env.STAFF_EMAIL} already works at another property. Use a different email for "${slug}".`);
    log('Staff membership updated.');
    const link = await admin('generate_link', { type: 'recovery', email: env.STAFF_EMAIL },
      z.object({ hashed_token: z.string().min(1) }), 'make set-password link');
    log(`${new URL(env.NEXT_PUBLIC_SITE_URL).origin}/staff/set-password?token_hash=${encodeURIComponent(link.hashed_token)}`);
    log('Send this link to staff. It works once and expires in about an hour (Supabase Auth > Email OTP expiry). Run `npm run db:setup` again for a new link.');
  }
  const site = env.NEXT_PUBLIC_SITE_URL ? new URL(env.NEXT_PUBLIC_SITE_URL) : undefined;
  if (site?.protocol !== 'https:' || !env.CRON_SECRET) {
    log('Cron skipped: set an HTTPS NEXT_PUBLIC_SITE_URL and CRON_SECRET, then rerun npm run db:setup.');
    return;
  }
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(726193401)');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_cron; CREATE EXTENSION IF NOT EXISTS pg_net; CREATE EXTENSION IF NOT EXISTS supabase_vault;');
    const secret = await client.query("SELECT id FROM vault.secrets WHERE name='parking_cron_secret'");
    if (secret.rowCount) {
      await client.query('SELECT vault.update_secret($1,$2)', [secret.rows[0].id, env.CRON_SECRET]);
    } else {
      await client.query("SELECT vault.create_secret($1,'parking_cron_secret')", [env.CRON_SECRET]);
    }
    await client.query("SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname='parking-every-minute'");
    const url = `${site.origin}/api/cron`.replaceAll("'", "''");
    await client.query("SELECT cron.schedule('parking-every-minute','* * * * *',$1)", [`SELECT net.http_post(
      url := '${url}',
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' ||
        (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='parking_cron_secret')),
      body := '{}'::jsonb,
      timeout_milliseconds := 60000
    );`]);
    await client.query('COMMIT');
    log('Cron scheduled every minute.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export function connectionOptions(env: Readonly<Record<string, string | undefined>>) {
  const connection = env.DATABASE_URL_DIRECT || env.DATABASE_URL;
  if (!connection) throw new Error('Database URL required');
  const endpoint = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(endpoint.protocol)) throw new Error('PostgreSQL URL required');
  return databaseConnectionOptions(endpoint, env);
}

async function main() {
  if (existsSync('.env.local')) process.loadEnvFile('.env.local');
  const client = new Client(connectionOptions(process.env));
  try {
    await client.connect();
    await provision(client);
    console.log('Database setup complete.');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    if (error instanceof StaffSetupError) console.error(error.message);
    else console.error('Database setup failed. Check database access, migration SQL, and extension permissions. No credentials logged.');
    process.exitCode = 1;
  });
}

