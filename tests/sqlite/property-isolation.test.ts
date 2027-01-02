import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withProperty } from '../../lib/db';
import { transaction, transactionAcrossProperties, type SqlValue } from '../../lib/sqlite';
import { reserveGuestPermit } from '../../lib/server/booking';
import { getSettings, updateSettings } from '../../lib/server/settings';
import { cancelPermit } from '../../lib/server/staff-records';
import { withPermitToken } from '../../lib/server/property-scope';
import { createPermitToken } from '../../lib/token';
import { startDatabase } from './harness';

// Runs the app's own transaction() path against two properties.
let db: ReturnType<typeof startDatabase>;
let permitAtOne: string;
const staffAtTwo = '00000000-0000-4000-8000-000000000002';
const query = async <T>(sql: string, params: SqlValue[] = []) => transaction(tx => tx.query<T>(sql, params) as unknown[]) as T[];
const everywhere = <T>(sql: string, params: SqlValue[] = []) => transactionAcrossProperties(tx => tx.query<T>(sql, params) as unknown[]) as T[];
const reserve = async () => transaction(tx => {
  const at = (minutes: number) => new Date(Date.parse(tx.now) + minutes * 60_000).toISOString();
  return reserveGuestPermit(tx, { plate: 'SAME1', make: 'Ford', email: 'guest@example.com', mode: 'hourly', quantity: 60,
    unitRateCents: 300, amountCents: 300, startsAt: tx.now, endsAt: at(60), holdUntil: at(30), termsVersion: '2026-12-21' });
});

beforeEach(async () => {
  db = startDatabase();
  transactionAcrossProperties(tx => {
    tx.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (2,'second','Second','America/New_York',$1)", [tx.now]);
    tx.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone)
      VALUES (2,2,1,300,2000,'America/New_York')`);
    tx.query('UPDATE main.settings SET capacity=1 WHERE property_id=1');
    tx.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,'two@example.com',2)", [staffAtTwo]);
  });
  permitAtOne = (await withProperty(1, reserve)).permitId;
});
afterEach(() => db.stop());

test('a property sees, changes and counts only its own rows', async () => {
  await withProperty(2, async () => {
    expect(await query('SELECT id FROM permits')).toEqual([]);
    expect(await query('SELECT id FROM orders')).toEqual([]);
    expect(await query('UPDATE main.permits SET plate=$1 WHERE property_id=current_property() RETURNING id', ['STOLEN'])).toEqual([]);
    // A write that forgets its property is refused, not quietly applied.
    await expect(query('UPDATE main.permits SET plate=$1 RETURNING id', ['STOLEN'])).rejects.toThrow('Property write refused');
    await expect(query('DELETE FROM main.orders')).rejects.toThrow('Property write refused');
    expect(await query('SELECT property_id, capacity FROM settings')).toEqual([{ propertyId: 2, capacity: 1 }]);
    expect(await query('SELECT id FROM properties')).toEqual([{ id: 2 }]);
    // Property 1's lot is full; property 2's capacity of 1 is still free, and the same plate may park here.
    expect((await reserve()).permitId).toEqual(expect.any(String));
  });
  expect(await withProperty(1, () => query('SELECT plate FROM permits'))).toEqual([{ plate: 'SAME1' }]);
  expect(everywhere('SELECT property_id, count(*) AS n FROM main.permits WHERE property_id IN (1,2) GROUP BY 1 ORDER BY 1'))
    .toEqual([{ propertyId: 1, n: 1 }, { propertyId: 2, n: 1 }]);
});

test("a property cannot write a row into another property or link to another property's rows", async () => {
  const [{ orderId }] = everywhere<{ orderId: string }>('SELECT id AS order_id FROM main.orders WHERE permit_id=$1', [permitAtOne]);
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  await withProperty(2, async () => {
    // Each insert is valid in every way except that it points at property 1's permit or order.
    for (const [table, columns, values] of [
      ['audit_events', 'id,property_id,permit_id,actor,action,created_at', ['probe', 2, permitAtOne, 'system', 'probe', now]],
      ['notifications', 'id,property_id,permit_id,kind,dedupe_key,next_attempt_at,created_at', ['probe', 2, permitAtOne, 'confirmation', 'probe', now, now]],
      ['orders', 'id,property_id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,created_at',
        ['probe', 2, permitAtOne, 'initial', 'offline', 1, 'hourly', 0, 0, later, 'paid', now]],
      ['refunds', 'id,property_id,order_id,amount_cents,reason,status,created_at', ['probe', 2, orderId, 1, 'probe', 'pending', now]],
    ] as const) {
      const sql = `INSERT INTO main.${table}(${columns}) VALUES (${values.map((_, index) => `$${index + 1}`).join(',')})`;
      await expect(query(sql, [...values]), sql).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' });
      // The same row under property 1's own number is refused before it is written.
      await expect(query(sql, values.map((value, index) => index === 1 ? 1 : value)), sql).rejects.toThrow('Property write refused');
    }
    await expect(query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone)
      VALUES (1,1,1,1,1,'America/New_York')`)).rejects.toThrow('Property write refused');
    await expect((async () => transaction(tx => cancelPermit(tx, { permitId: permitAtOne, reason: 'probe', staffId: staffAtTwo })))())
      .rejects.toMatchObject({ code: 'not_found' });
  });
  expect(everywhere('SELECT status FROM main.permits WHERE id=$1', [permitAtOne])).toEqual([{ status: 'pending' }]);
  expect(everywhere("SELECT count(*) AS n FROM main.audit_events WHERE action='probe'")).toEqual([{ n: 0 }]);
});

test('a query with no property fails, and a failed query leaves no property on the connection', async () => {
  await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'configuration_error' });
  await expect(withProperty(2, () => query('SELECT * FROM missing'))).rejects.toThrow('no such table');
  await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'configuration_error' });
  // Plain table names need a property, so one left behind would answer here.
  expect(() => everywhere('SELECT id FROM permits')).toThrow('A property transaction is required.');
});

test('a failed settings save changes neither the time zone nor the lot', async () => {
  const settings = await withProperty(2, getSettings);
  everywhere("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (9,'no-lot','Before','America/Chicago',$1)", [new Date().toISOString()]);
  await expect(withProperty(9, () => updateSettings({ ...settings, timezone: 'America/New_York' }, 'staff'))).rejects.toThrow('Parking settings are missing.');
  expect(everywhere('SELECT timezone FROM main.properties WHERE id=9')).toEqual([{ timezone: 'America/Chicago' }]);
});

test('staff cannot rename their property, through settings or directly', async () => {
  const [before] = everywhere<{ name: string }>('SELECT name FROM main.properties WHERE id=2');
  const settings = await withProperty(2, getSettings);
  await withProperty(2, () => updateSettings({ ...settings, propertyName: 'Renamed' } as Parameters<typeof updateSettings>[0], 'staff'));
  await expect(withProperty(2, () => query("UPDATE main.properties SET name='Renamed' WHERE id=current_property()"))).rejects.toThrow('Property write refused');
  expect(everywhere('SELECT name FROM main.properties WHERE id=2')).toEqual([before]);
});


test('saving a changed hourly maximum persists only for the selected property', async () => {
  const other = await withProperty(1, getSettings);
  const settings = await withProperty(2, getSettings);
  for (const hourlyMaxHours of [5, 1, 24]) {
    const saved = await withProperty(2, () => updateSettings({ ...settings, hourlyMaxHours, reminderMinutes: 7 }, 'staff'));
    expect(saved.hourlyMaxHours).toBe(hourlyMaxHours);
    expect((await withProperty(2, getSettings)).hourlyMaxHours).toBe(hourlyMaxHours);
    expect((await withProperty(1, getSettings)).hourlyMaxHours).toBe(other.hourlyMaxHours);
  }
});

test('a permit link opens the property that issued it', async () => {
  vi.stubEnv('PERMIT_LINK_SECRET', 'test-only-permit-token-secret-of-enough-length');
  const permitAtTwo = (await withProperty(2, reserve)).permitId;
  for (const [id, property] of [[permitAtOne, 1], [permitAtTwo, 2]] as const) {
    expect(await withPermitToken(createPermitToken(id), async () => query('SELECT id,property_id FROM permits'))).toEqual([{ id, propertyId: property }]);
  }
  vi.unstubAllEnvs();
});
