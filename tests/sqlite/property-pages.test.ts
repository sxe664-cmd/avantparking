import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { RESERVED_SLUGS } from '../../lib/property-slug';
import { transaction } from '../../lib/sqlite';
import { listLiveProperties, propertyBrand, propertyLogo, withPropertySlug } from '../../lib/server/property-scope';
import { listSetupProperties, setupProperty } from '../../lib/server/auth';
import { startDatabase } from './harness';
import { openSql } from './sql';

let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
  sql.query('UPDATE main.properties SET logo=$1,logo_type=$2 WHERE id=101', [Buffer.from([137,80,78,71,13,10,26,10]), 'image/png']);
});
afterEach(() => { sql.close(); db.stop(); });

test('the root lists only properties with a saved lot, with their logo flag', async () => {
  sql.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (104,'not-set-up','Not Set Up','UTC',at(0))");
  const { rows } = sql.query('SELECT p.slug FROM main.properties p JOIN main.settings s ON s.property_id=p.id');
  expect(rows.length).toBeGreaterThan(1);
  const live = await listLiveProperties();
  expect(live.map(property => property.slug).sort()).toEqual(rows.map(row => row.slug).sort());
  expect(live.some(property => property.slug === 'not-set-up')).toBe(false);
  expect(live.filter(property => property.hasLogo).map(property => property.slug)).toEqual(
    sql.query('SELECT slug FROM main.properties WHERE id=101').rows.map(row => row.slug));
});

test('the property picker and setup header read each property\'s logo flag', async () => {
  const flags = Object.fromEntries((await listSetupProperties()).map(property => [property.id, property.hasLogo]));
  expect(flags[101]).toBe(true);
  expect(flags[102]).toBe(false);
  expect((await setupProperty(101))?.hasLogo).toBe(true);
});

test('SQL and TypeScript reserve exactly the same addresses', async () => {
  const schema = await readFile('drizzle/0000_init.sql', 'utf8');
  const list = schema.split('slug NOT IN (')[1].split(')')[0];
  expect([...list.matchAll(/'([^']+)'/g)].map(match => match[1])).toEqual([...RESERVED_SLUGS]);
  for (const slug of RESERVED_SLUGS) {
    expect(() => sql.query('INSERT INTO main.properties(slug,name,timezone,created_at) VALUES ($1,$2,$3,at(0))', [slug, 'Reserved', 'UTC']))
      .toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }));
  }
});

test('logos require paired safe types and at most 256 KB', async () => {
  for (const [logo, type] of [[Buffer.alloc(262145), 'image/png'], [Buffer.from('<svg/>'), 'image/svg+xml'],
    [Buffer.from('png'), null], [null, 'image/png']]) {
    expect(() => sql.query('UPDATE main.properties SET logo=$1,logo_type=$2 WHERE id=101', [logo, type]))
      .toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK', message: expect.stringContaining('properties_logo_check') }));
  }
  sql.query('UPDATE main.properties SET logo=$1,logo_type=$2 WHERE id=101', [Buffer.alloc(262144), 'image/webp']);
  expect(await propertyLogo('other-101')).toEqual({ bytes: Buffer.alloc(262144), type: 'image/webp' });
  expect(await propertyLogo('other-102')).toBeUndefined();
  expect(await propertyLogo('unknown-property')).toBeUndefined();
  expect(await propertyLogo('api')).toBeUndefined();
});

test('slug lookup scopes brand and queries to the selected seeded property', async () => {
  for (const id of [101, 102, 103]) {
    await withPropertySlug(`other-${id}`, async () => {
      expect(transaction(tx => tx.query('SELECT id FROM properties'))).toEqual([{ id }]);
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
