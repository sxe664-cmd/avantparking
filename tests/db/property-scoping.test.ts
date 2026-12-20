import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { applyMigrations } from '../../scripts/setup-supabase';
import { startDatabase } from './harness';

// Each property sees only its own rows. The app runs queries as parking_app with app.property_id set,
// and row level security does the filtering, so a forgotten WHERE cannot leak another property's data.
const APP_ROLE = 'parking_app';
// Infrastructure tables written by the server itself, never through parking_app.
const UNSCOPED_TABLES: Record<string, string> = {
  incident_alert_limits: 'alert repeat limits, keyed by property_id explicitly',
  parking_schema_migrations: 'migration ledger, written only by the setup script',
};

let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  db = await startDatabase('0001_init.sql');
  const client = await db.pool.connect();
  try { await applyMigrations(client); } finally { client.release(); }
});
afterAll(async () => { if (db) await db.stop(); });
const rows = async (sql: string) => (await db.pool.query(sql)).rows;

test('the app role cannot bypass row level security', async () => {
  expect(await rows(`SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname='${APP_ROLE}'`))
    .toEqual([{ rolname: APP_ROLE, rolsuper: false, rolbypassrls: false, rolcanlogin: false }]);
});

test('every property table takes property_id from the request scope', async () => {
  const tables = await rows(`SELECT c.relname, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default
    FROM pg_class c LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='property_id' AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND c.relname<>'properties' ORDER BY 1`);
  const wrong = tables.filter(t => !(t.relname in UNSCOPED_TABLES) && !(t.attnotnull && t.default === 'current_property_id()'));
  expect(wrong).toEqual([]);
});

test('every table the app can reach has exactly the property policy', async () => {
  const tables = await rows(`SELECT c.relname, array_agg(p.polcmd::text || ' ' || pg_get_expr(p.polqual, p.polrelid)
      || ' ' || pg_get_expr(p.polwithcheck, p.polrelid)) FILTER (WHERE p.oid IS NOT NULL) AS policies
    FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid=c.oid
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' GROUP BY 1 ORDER BY 1`);
  const exact = (column: string) => `* (${column} = ( SELECT current_property_id() AS current_property_id)) (${column} = ( SELECT current_property_id() AS current_property_id))`;
  expect(tables.filter(t => !(t.relname in UNSCOPED_TABLES)
    && JSON.stringify(t.policies) !== JSON.stringify([exact(t.relname === 'properties' ? 'id' : 'property_id')]))).toEqual([]);
  const reachable = await rows(`SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'
    AND has_table_privilege('${APP_ROLE}', oid, 'SELECT,INSERT,UPDATE,DELETE')`);
  expect(reachable.map(t => t.relname).filter(name => name in UNSCOPED_TABLES)).toEqual([]);
});

test('every link between property rows includes property_id', async () => {
  // A foreign key check skips row level security, so the link itself must keep both rows in one property.
  const links = await rows(`SELECT c.conname FROM pg_constraint c
    WHERE c.contype='f' AND c.connamespace='public'::regnamespace AND c.confrelid<>'public.properties'::regclass
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id' AND a.attnum=ANY(c.conkey))`);
  expect(links).toEqual([]);
});

test('no function runs with its owner rights or reads a fixed settings row', async () => {
  expect(await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef`)).toEqual([]);
  expect(await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosrc ~* '\\mid\\s*=\\s*1\\M'`)).toEqual([]);
  expect(await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND NOT has_function_privilege('${APP_ROLE}', oid, 'EXECUTE')`)).toEqual([]);
});

test('no server code reads a fixed row by id 1', () => {
  const hits: string[] = [];
  for (const root of ['app', 'lib']) {
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(file) || file.includes('.test.')) continue;
      readFileSync(`${root}/${file}`, 'utf8').split('\n').forEach((line, i) => {
        if (/\bid\s*=\s*1\b/.test(line)) hits.push(`${root}/${file}:${i + 1}`);
      });
    }
  }
  expect(hits).toEqual([]);
});
