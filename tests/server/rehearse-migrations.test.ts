import { afterAll, beforeAll, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDatabase } from '../db/harness';
import { applyMigrations, unwrapMigration } from '../../scripts/setup-supabase';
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
      'keeps every row', 'refuses parking functions for the owner', 'the app role sees only its property', 'rolls back completely']));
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

test('every migration passes the transaction rule, which refuses a COMMIT in the middle', () => {
  return readdir(source).then(async files => {
    for (const file of files.filter(f => f.endsWith('.sql'))) {
      expect(() => unwrapMigration(readFileSync(join(source, file), 'utf8')), file).not.toThrow();
    }
    for (const control of ['COMMIT;', 'END;', 'ROLLBACK;', 'begin;', 'START TRANSACTION;', 'SAVEPOINT s;']) {
      expect(() => unwrapMigration(`BEGIN;\nSELECT 1;\n${control}\nSELECT 2;\nCOMMIT;\n`), control).toThrow(/only begin with BEGIN/);
    }
    expect(() => unwrapMigration("BEGIN;\nDO $$ BEGIN PERFORM 1; END; $$;\nSELECT 'COMMIT;';\n-- END;\nCOMMIT;\n")).not.toThrow();
  });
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