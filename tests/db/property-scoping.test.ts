import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { applyMigrations } from '../../scripts/setup-supabase';
import { separationProblems } from '../../scripts/property-separation';
import { startDatabase } from './harness';

// Each property sees only its own rows. The app runs queries as parking_app with app.property_id set,
// and row level security does the filtering, so a forgotten WHERE cannot leak another property's data.
// The rules live in scripts/property-separation.ts so the migration rehearsal checks production with the same ones.
let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  db = await startDatabase('0001_init.sql');
  const client = await db.pool.connect();
  try { await applyMigrations(client); } finally { client.release(); }
});
afterAll(async () => { if (db) await db.stop(); });

test('the migrated database matches the property separation design', async () => {
  const client = await db.ownerPool.connect();
  try { expect(await separationProblems(client)).toEqual([]); } finally { client.release(); }
});

test('a table the app cannot reach, such as one an extension adds, is not a problem', async () => {
  const client = await db.ownerPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TABLE public.spatial_ref_sys(srid int PRIMARY KEY)');
    expect(await separationProblems(client)).toEqual([]);
  } finally { await client.query('ROLLBACK'); client.release(); }
});
test('each kind of drift from the design is reported', async () => {
  const client = await db.ownerPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER POLICY property_scope ON public.permits WITH CHECK (true)');
    await client.query('ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY');
    await client.query('CREATE OR REPLACE FUNCTION public.current_property_id() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT 1 $$');
    await client.query('ALTER ROLE parking_app BYPASSRLS');
    await client.query('GRANT ALL ON public.notifications TO parking_app');
    await client.query('GRANT CREATE ON SCHEMA public TO parking_app');
    await client.query('CREATE VIEW public.permit_directory AS SELECT property_id, id, email FROM public.permits');
    await client.query('GRANT SELECT ON public.permit_directory TO parking_app');
    await client.query('CREATE SCHEMA side; CREATE TABLE side.notes(x int); GRANT USAGE ON SCHEMA side TO parking_app; GRANT SELECT (x) ON side.notes TO parking_app');    expect(await separationProblems(client)).toEqual(expect.arrayContaining([
      'parking_app can bypass row level security or log in',
      'orders does not have exactly the property policy with row level security on',
      'permits does not have exactly the property policy with row level security on',
      'current_property_id() differs from the tested version',
      'parking_app can reach public.permit_directory, which is not a property table',
      'parking_app can reach side.notes, which is not a property table',
      'parking_app can use schema side',
      'parking_app holds TRUNCATE, TRIGGER or REFERENCES on notifications',
      'parking_app can create objects in schema public',
    ]));
  } finally { await client.query('ROLLBACK'); client.release(); }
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
