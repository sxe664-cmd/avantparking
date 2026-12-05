import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, type ClientBase } from 'pg';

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
        // Existing migrations wrap themselves; tracking must share their transaction.
        await client.query(sql.replace(/^\s*BEGIN\s*;/i, '').replace(/COMMIT\s*;\s*$/i, ''));
        await client.query('INSERT INTO public.parking_schema_migrations(filename) VALUES ($1)', [file]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
}

class StaffSetupError extends Error {}

export async function provision(client: ClientBase, env: Readonly<Record<string, string | undefined>> = process.env, log = console.log) {
  await applyMigrations(client);
  if (env.STAFF_EMAIL) {
    const user = await client.query('SELECT id, email FROM auth.users WHERE lower(email)=lower($1)', [env.STAFF_EMAIL]);
    if (user.rowCount === 1) {
      await client.query(`INSERT INTO public.staff(user_id,email) VALUES ($1,$2)
        ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email`, [user.rows[0].id, user.rows[0].email]);
      log('Staff allow-list updated.');
    } else {
      throw new StaffSetupError('Migrations applied, but no matching Auth user exists for STAFF_EMAIL. Supabase Dashboard > Authentication > Users > Add user: create the user with STAFF_EMAIL, disable Allow new users to sign up under Sign In / Providers, then rerun npm run db:setup.');
    }
    log('Supabase Dashboard > Authentication > Sign In / Providers: disable Allow new users to sign up.');
  }
  if (!env.STAFF_EMAIL && !(await client.query('SELECT 1 FROM public.staff LIMIT 1')).rowCount) {
    throw new StaffSetupError('Migrations applied, but the staff allow-list is empty. Set STAFF_EMAIL to an existing Supabase Auth user and rerun npm run db:setup.');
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
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  const ca = env.DATABASE_CA_CERT?.replaceAll('\\n', '\n').trim() || undefined;
  for (const name of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation']) endpoint.searchParams.delete(name);
  return { connectionString: endpoint.toString(), ssl: local ? false as const : { rejectUnauthorized: true, ca } };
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

