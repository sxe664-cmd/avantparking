// Rehearses this branch's unapplied migrations on the database in .env.local, then rolls everything back.
// Run it before a production deploy: it reports whether the migrations apply and keep every row, and
// whether property separation holds, without changing the database. It never prints the connection string.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, type ClientBase } from 'pg';
import { connectionOptions, unwrapMigration } from './setup-supabase';

type Check = { name: string; ok: boolean; detail?: string };

// Tables a migration may empty on purpose: the alert repeat limits are a cache.
const CACHE_TABLES = new Set(['parking_schema_migrations', 'incident_alert_limits']);

/** A database error's code only: its message can quote stored values, such as an encrypted credential. */
function safeReason(error: unknown) {
  if (error instanceof Error && 'severity' in error) return `database error ${(error as { code?: string }).code}`;
  return error instanceof Error ? error.message : 'unknown error';
}

async function rowCounts(client: ClientBase) {
  const tables = (await client.query<{ relname: string }>(`SELECT relname FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname`)).rows.map(r => r.relname);
  const counts: Record<string, number> = {};
  for (const table of tables) counts[table] = (await client.query(`SELECT count(*)::int AS n FROM public."${table}"`)).rows[0].n;
  return counts;
}

/** Applies pending migrations inside one transaction, checks them, and always rolls back. */
export async function rehearse(client: ClientBase, directory = join(process.cwd(), 'supabase', 'migrations')) {
  const ledger = (await client.query("SELECT to_regclass('public.parking_schema_migrations') IS NOT NULL AS present")).rows[0].present
    ? (await client.query<{ filename: string }>('SELECT filename FROM public.parking_schema_migrations')).rows.map(r => r.filename) : [];
  const pending = (await readdir(directory)).filter(f => f.endsWith('.sql') && !ledger.includes(f)).sort();
  const checks: Check[] = [];
  const level = ledger.toSorted().at(-1) ?? null;
  if (!pending.length) return { level, pending, checks };
  const before = await rowCounts(client);
  await client.query('BEGIN');
  try {
    for (const file of pending) {
      await client.query(`SAVEPOINT migration`);
      try {
        await client.query(unwrapMigration(await readFile(join(directory, file), 'utf8')));
        checks.push({ name: `applies ${file}`, ok: true });
      } catch (error) {
        checks.push({ name: `applies ${file}`, ok: false, detail: safeReason(error) });
        await client.query('ROLLBACK TO SAVEPOINT migration');
        return { level, pending, checks };
      }
    }
    const after = await rowCounts(client);
    const changed = Object.keys(before).filter(table => !CACHE_TABLES.has(table) && after[table] !== before[table]);
    checks.push({ name: 'keeps every row', ok: !changed.length, detail: changed.join(', ') || undefined });
    if ((await client.query("SELECT to_regprocedure('public.require_property_scope()') IS NOT NULL AS present")).rows[0].present) {
      await client.query("SELECT set_config('app.property_id', (SELECT min(id)::text FROM public.properties), true)");
      await client.query('SAVEPOINT probe');
      try {
        await client.query('SELECT public.void_order(NULL)');
        checks.push({ name: 'refuses parking functions for the owner', ok: false });
      } catch (error) {
        checks.push({ name: 'refuses parking functions for the owner', ok: /run only through the app/.test((error as Error).message) });
      }
      await client.query('ROLLBACK TO SAVEPOINT probe');
      // A second property with a car on it, so the check means something on a database with one property.
      const { id: probe } = (await client.query(`INSERT INTO public.properties(slug, name, timezone)
        VALUES ('rehearsal-probe', 'Rehearsal probe', 'UTC') RETURNING id`)).rows[0];
      await client.query(`INSERT INTO public.permits(property_id, room, plate, make, color, email, mode, status, source, starts_at, ends_at)
        VALUES ($1, '', 'PROBE1', 'Probe', '', 'probe@example.com', 'hourly', 'active', 'manual', now(), now() + interval '1 hour')`, [probe]);
      await client.query('SET LOCAL ROLE parking_app');
      const app = (await client.query(`SELECT public.require_property_scope() AS property,
        (SELECT count(*)::int FROM public.permits WHERE property_id = $1) AS seen,
        (SELECT count(*)::int FROM public.properties WHERE id = $1) AS property_seen`, [probe])).rows[0];
      const changedElsewhere = (await client.query('UPDATE public.permits SET make = make WHERE property_id = $1', [probe])).rowCount;
      checks.push({ name: 'the app role sees only its property', ok: app.seen === 0 && app.property_seen === 0 && changedElsewhere === 0,
        detail: `property ${app.property}` });
      await client.query('RESET ROLE');
    }
  } finally {
    await client.query('ROLLBACK');
  }
  const unchanged = await rowCounts(client);
  checks.push({ name: 'rolls back completely', ok: JSON.stringify(unchanged) === JSON.stringify(before) });
  return { level, pending, checks };
}

async function main() {
  if (existsSync('.env.local')) process.loadEnvFile('.env.local');
  const client = new Client(connectionOptions(process.env));
  await client.connect();
  try {
    const { level, pending, checks } = await rehearse(client);
    console.log(`Database migration level: ${level ?? 'none'}`);
    if (!pending.length) return console.log('No migrations to rehearse.');
    console.log(`Rehearsing: ${pending.join(', ')}`);
    for (const check of checks) console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
    if (checks.some(check => !check.ok)) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Rehearsal failed before it could finish. Check database access. No credentials logged; nothing was changed.');
    process.exitCode = 1;
  });
}
