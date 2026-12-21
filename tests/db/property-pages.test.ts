import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { RESERVED_SLUGS } from '../../lib/property-slug';
import { query } from '../../lib/db';
import { listLiveProperties, propertyBrand, propertyLogo, withPropertySlug } from '../../lib/server/property-scope';
import { listSetupProperties, setupProperty } from '../../lib/server/auth';
import { runMigration } from '../../scripts/setup-supabase';
import { seedOtherProperties, startDatabase } from './harness';

let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  db = await startDatabase('0023_property_pages.sql');
  const client = await db.ownerPool.connect();
  try {
    await client.query('BEGIN');
    await runMigration(client, await readFile('supabase/migrations/0023_property_pages.sql', 'utf8'));
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  await seedOtherProperties(db.ownerPool);
  await db.ownerPool.query('UPDATE properties SET logo=$1,logo_type=$2 WHERE id=101', [Buffer.from([137,80,78,71,13,10,26,10]), 'image/png']);
  vi.stubEnv('DATABASE_URL', `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
});
afterAll(async () => { vi.unstubAllEnvs(); await db?.stop(); });

test('the root lists only properties with a saved lot, with their logo flag', async () => {
  await db.ownerPool.query("INSERT INTO properties(id,slug,name,timezone) VALUES (104,'not-set-up','Not Set Up','UTC')");
  const { rows } = await db.ownerPool.query('SELECT p.slug FROM properties p JOIN settings s ON s.property_id=p.id');
  expect(rows.length).toBeGreaterThan(1);
  const live = await listLiveProperties();
  expect(live.map(property => property.slug).sort()).toEqual(rows.map(row => row.slug).sort());
  expect(live.some(property => property.slug === 'not-set-up')).toBe(false);
  expect(live.filter(property => property.hasLogo).map(property => property.slug)).toEqual(
    (await db.ownerPool.query('SELECT slug FROM properties WHERE id=101')).rows.map(row => row.slug));
});

test('the property picker and setup header read each property\'s logo flag', async () => {
  const flags = Object.fromEntries((await listSetupProperties()).map(property => [property.id, property.hasLogo]));
  expect(flags[101]).toBe(true);
  expect(flags[102]).toBe(false);
  expect((await setupProperty(101))?.hasLogo).toBe(true);
});

test('SQL and TypeScript reserve exactly the same addresses', async () => {
  const sql = await readFile('supabase/migrations/0023_property_pages.sql', 'utf8');
  const list = sql.split('slug NOT IN (')[1].split(')')[0];
  expect([...list.matchAll(/'([^']+)'/g)].map(match => match[1])).toEqual([...RESERVED_SLUGS]);
  for (const slug of RESERVED_SLUGS) {
    await expect(db.ownerPool.query('INSERT INTO properties(slug,name,timezone) VALUES ($1,$2,$3)', [slug, 'Reserved', 'UTC']))
      .rejects.toMatchObject({ code: '23514' });
  }
});

test('logos require paired safe types and at most 256 KB', async () => {
  for (const [logo, type] of [[Buffer.alloc(262145), 'image/png'], [Buffer.from('<svg/>'), 'image/svg+xml'],
    [Buffer.from('png'), null], [null, 'image/png']]) {
    await expect(db.ownerPool.query('UPDATE properties SET logo=$1,logo_type=$2 WHERE id=101', [logo, type]))
      .rejects.toMatchObject({ code: '23514' });
  }
  await db.ownerPool.query('UPDATE properties SET logo=$1,logo_type=$2 WHERE id=101', [Buffer.alloc(262144), 'image/webp']);
  expect(await propertyLogo('other-101')).toEqual({ bytes: Buffer.alloc(262144), type: 'image/webp' });
  expect(await propertyLogo('other-102')).toBeUndefined();
  expect(await propertyLogo('unknown-property')).toBeUndefined();
  expect(await propertyLogo('api')).toBeUndefined();
});

test('slug lookup scopes brand and queries to the selected seeded property', async () => {
  for (const id of [101, 102, 103]) {
    await withPropertySlug(`other-${id}`, async () => {
      expect(await query('SELECT id FROM properties')).toEqual([{ id }]);
      expect(await propertyBrand()).toEqual({ slug: `other-${id}`, name: `Other ${id}`, hasLogo: id === 101 });
    });
  }
});

test('unknown, invalid and reserved addresses have a not-found code and never run the callback', async () => {
  const callback = vi.fn(async () => undefined);
  for (const slug of ['unknown-property', 'BAD', ...RESERVED_SLUGS]) {
    await expect(withPropertySlug(slug, callback)).rejects.toMatchObject({ name: 'AppError', code: 'property_not_found' });
  }
  expect(callback).not.toHaveBeenCalled();
});
