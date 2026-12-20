import { afterAll, beforeAll, expect, test } from 'vitest';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDatabase } from '../db/harness';
import { applyMigrations } from '../../scripts/setup-supabase';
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
      expect(checks.at(-1)).toMatchObject({ name: 'applies 0999_broken.sql', ok: false, detail: 'division by zero' });
    } finally { client.release(); }
    expect(await snapshot()).toEqual(before);
  } finally { await rm(broken, { recursive: true, force: true }); }
});
