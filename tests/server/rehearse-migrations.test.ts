import { afterAll, beforeAll, expect, test } from 'vitest';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDatabase } from '../db/harness';
import { applyMigrations, runMigration } from '../../scripts/setup-supabase';
import { rehearse } from '../../scripts/rehearse-migrations';

// A database at 0015, the level production was at before the property work, with real rows in it.
const source = join(process.cwd(), 'supabase', 'migrations');
let db: Awaited<ReturnType<typeof startDatabase>>;
let directory: string;

beforeAll(async () => {
  db = await startDatabase('0001_init.sql');
  directory = await mkdtemp(join(tmpdir(), 'parking-rehearsal-'));
  for (const file of (await readdir(source)).filter(f => f < '0016')) await cp(join(source, file), join(directory, file));
  const client = await db.pool.connect();
  try {
    await applyMigrations(client, directory);
    await client.query(`INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at)
      VALUES ('','OLD1','Ford','','old@example.com','hourly','active','manual',now(),now()+interval '1 hour')`);
  } finally { client.release(); }
}, 120000);
afterAll(async () => { await db?.stop(); await rm(directory, { recursive: true, force: true }); }, 30000);

const snapshot = async () => (await db.pool.query(`SELECT
  (SELECT max(filename) FROM parking_schema_migrations) AS level,
  (SELECT count(*)::int FROM permits) AS permits,
  to_regclass('public.properties') AS properties`)).rows[0];

test("rehearses this branch's migrations on a production-level database and changes nothing", async () => {
  const before = await snapshot();
  expect(before).toEqual({ level: '0015_guest_phone_optional.sql', permits: 1, properties: null });
  const client = await db.pool.connect();
  try {
    const result = await rehearse(client);
    expect(result.level).toBe('0015_guest_phone_optional.sql');
    expect(result.pending[0]).toBe('0016_properties.sql');
    expect(result.checks.filter(check => !check.ok)).toEqual([]);
    expect(result.checks.map(check => check.name)).toEqual(expect.arrayContaining([
      'keeps every row', 'refuses parking functions for the owner', 'property separation matches the tested design',
      'the app role sees only its property', 'rolls back completely']));
  } finally { client.release(); }
  expect(await snapshot()).toEqual(before);
});

test('reports a migration that fails and still changes nothing', async () => {
  const broken = await mkdtemp(join(tmpdir(), 'parking-broken-'));
  try {
    for (const file of await readdir(source)) await cp(join(source, file), join(broken, file));
    await writeFile(join(broken, '0999_broken.sql'), 'BEGIN;\nSELECT 1/0;\nCOMMIT;\n');
    const before = await snapshot();
    const client = await db.pool.connect();
    try {
      const { checks } = await rehearse(client, broken);
      expect(checks.at(-1)).toMatchObject({ name: 'applies 0999_broken.sql', ok: false, detail: 'database error 22012' });
    } finally { client.release(); }
    expect(await snapshot()).toEqual(before);
  } finally { await rm(broken, { recursive: true, force: true }); }
});

// Each case below is one a reviewer showed could fool or damage the rehearsal.
async function rehearseWith(extra: string) {
  const directory = await mkdtemp(join(tmpdir(), 'parking-extra-'));
  try {
    for (const file of await readdir(source)) await cp(join(source, file), join(directory, file));
    await writeFile(join(directory, '0999_extra.sql'), extra);
    const client = await db.pool.connect();
    try { return (await rehearse(client, directory)).checks; } finally { client.release(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('Postgres refuses transaction control anywhere in a migration, and runs valid SQL a pattern check got wrong', async () => {
  const outcome = async (sql: string) => {
    const client = await db.ownerPool.connect();
    try {
      await client.query('BEGIN');
      try { await runMigration(client, `BEGIN;\n${sql}\nCOMMIT;\n`); return 'ran'; }
      catch (error) { return (error as Error).message; }
      finally { await client.query('ROLLBACK'); }
    } finally { client.release(); }
  };
  // Inputs a reviewer used to slip a commit past the earlier pattern check.
  for (const sql of ["SELECT '$tag$';\nCOMMIT AND CHAIN;\nSELECT '$tag$';", "SELECT E'\\' $x$';\nCOMMIT;\nSELECT E'$x$';",
    'SELECT 1;\nEND;', 'ROLLBACK;', 'SAVEPOINT s;', 'START TRANSACTION;']) {
    expect(await outcome(sql), sql).toMatch(/transaction commands/);
  }
  // Valid SQL the earlier pattern check refused.
  for (const sql of ['DO $a1$ BEGIN PERFORM 1; END; $a1$;', 'SELECT 1 AS "a;COMMIT;";', '/* outer /* nested */ x; COMMIT; */ SELECT 1;']) {
    expect(await outcome(sql), sql).toBe('ran');
  }
});
test('a migration that commits partway is refused before it runs, and nothing changes', async () => {
  const before = await snapshot();
  const checks = await rehearseWith("BEGIN;\nUPDATE permits SET make='CHANGED';\nCOMMIT;\nBEGIN;\nSELECT 1;\nCOMMIT;\n");
  expect(checks.at(-1)).toMatchObject({ name: 'applies 0999_extra.sql', ok: false });
  expect(await snapshot()).toEqual(before);
  expect((await db.pool.query("SELECT count(*)::int AS n FROM permits WHERE make='CHANGED'")).rows[0].n).toBe(0);
});

test('a migration that turns off row level security fails the separation check on a one-property database', async () => {
  const checks = await rehearseWith('BEGIN;\nALTER TABLE public.permits DISABLE ROW LEVEL SECURITY;\nCOMMIT;\n');
  expect(checks.find(check => check.name === 'the app role sees only its property')).toMatchObject({ ok: false });
});

test('a failing migration reports only the database error code, never the values in its message', async () => {
  const checks = await rehearseWith("BEGIN;\nSELECT 'secret-ciphertext-value'::integer;\nCOMMIT;\n");
  expect(checks.at(-1)).toMatchObject({ ok: false, detail: 'database error 22P02' });
  expect(JSON.stringify(checks)).not.toContain('secret-ciphertext-value');
});

test('emptying the alert repeat-limit cache on purpose is not reported as lost rows', async () => {
  // Bring the database to 0017 for real, add a cached limit, and rehearse 0018, which empties the cache.
  const directory = await mkdtemp(join(tmpdir(), 'parking-0017-'));
  try {
    for (const file of (await readdir(source)).filter(f => f < '0018')) await cp(join(source, file), join(directory, file));
    const client = await db.pool.connect();
    try {
      await applyMigrations(client, directory);
      await client.query("INSERT INTO incident_alert_limits(property, kind, fingerprint, last_posted_at) VALUES ('Sense28','cron_failed','x',now())");
      const { checks } = await rehearse(client);
      expect(checks.filter(check => !check.ok)).toEqual([]);
    } finally { client.release(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a migration that lets one property read another fails the separation check, whichever property leaks', async () => {
  const checks = await rehearseWith(`BEGIN;
INSERT INTO public.properties(slug, name, timezone) VALUES ('second', 'Second', 'UTC');
ALTER POLICY property_scope ON public.permits
  USING (property_id = public.current_property_id() OR plate = 'LEAK1');
INSERT INTO public.permits(property_id, room, plate, make, color, email, mode, status, source, starts_at, ends_at)
  SELECT id, '', 'LEAK1', 'Ford', '', 'leak@example.com', 'hourly', 'active', 'manual', now(), now() + interval '1 hour'
  FROM public.properties WHERE slug = 'second';
COMMIT;
`);
  expect(checks.find(check => check.name === 'the app role sees only its property')).toMatchObject({ ok: false });
});

test('a real property whose slug could match the probe does not break the rehearsal', async () => {
  const checks = await rehearseWith("BEGIN;\nINSERT INTO public.properties(slug, name, timezone) VALUES ('rehearsal-probe', 'Real', 'UTC');\nCOMMIT;\n");
  expect(checks.find(check => check.name === 'the app role sees only its property')).toMatchObject({ ok: true });
});

test('a migration that points the app at another property fails the separation check', async () => {
  const checks = await rehearseWith(`BEGIN;
CREATE OR REPLACE FUNCTION public.current_property_id() RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER
  AS $$ SELECT last_value::integer FROM public.properties_id_seq $$; -- the newest property, which is the probe
COMMIT;
`);
  expect(checks.find(check => check.name === 'the app role sees only its property')).toMatchObject({ ok: false });
});

test('SELECT INTO a table is refused cleanly, and CREATE TABLE AS is the form that works', async () => {
  const refused = await rehearseWith('BEGIN;\nSELECT 1 AS n INTO TEMP TABLE migration_scratch;\nCOMMIT;\n');
  expect(refused.at(-1)).toMatchObject({ name: 'applies 0999_extra.sql', ok: false, detail: 'database error 0A000' });
  const works = await rehearseWith('BEGIN;\nCREATE TEMP TABLE migration_scratch AS SELECT 1 AS n;\nCOMMIT;\n');
  expect(works.filter(check => !check.ok)).toEqual([]);
});

test('a migration that pins every request to one property fails the separation check', async () => {
  const checks = await rehearseWith('BEGIN;\nCREATE OR REPLACE FUNCTION public.current_property_id() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT 1 $$;\nCOMMIT;\n');
  expect(checks.find(check => check.name === 'the app role sees only its property')).toMatchObject({ ok: false });
});

test('a migration that lets the app write into another property fails the design check', async () => {
  const checks = await rehearseWith('BEGIN;\nALTER POLICY property_scope ON public.permits WITH CHECK (true);\nCOMMIT;\n');
  expect(checks.find(check => check.name === 'property separation matches the tested design')).toMatchObject({
    ok: false, detail: 'permits does not have exactly the property policy with row level security on' });
});