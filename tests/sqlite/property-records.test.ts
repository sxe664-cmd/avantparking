import { afterEach, beforeEach, expect, test } from 'vitest';
import { Worker } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { transaction, transactionAcrossProperties, type SqlValue } from '../../lib/sqlite';
import { addProperty, createLot, finishSetup, joinProperty, removeStaff, saveSettings, saveStripeAccount, saveStripeWebhook, recordStripeReadiness, recordStripeReadinessFailure } from '../../lib/server/property-records';
import { reserveGuestPermit } from '../../lib/server/booking';
import { startDatabase } from './harness';
let db: ReturnType<typeof startDatabase>;
beforeEach(() => { db = startDatabase(); setProperty(1); });
afterEach(() => { setProperty(undefined); db.stop(); });
const sql = <T>(s: string, p: SqlValue[] = []) => transaction(tx => tx.query<T>(s, p));
const settings = { capacity: 25, hourlyRateCents: 400, nightlyRateCents: 2500, hourlyEnabled: true, overnightEnabled: true, hourlyMaxHours: 12, overnightDurations: [1, 2], timezone: 'America/Chicago', reminderMinutes: 30, notifyExpiring: true, notifyExpired: true };
const key = (overrides: Partial<Parameters<typeof saveStripeAccount>[1]> = {}) => transaction(tx => saveStripeAccount(tx, { ciphertext: 'key', livemode: false, stripeAccountId: 'acct_one', checkedAt: tx.now, chargesEnabled: true, disabledReason: null, staffId: 'user_staff', ...overrides }));
const webhook = () => transaction(tx => saveStripeWebhook(tx, { ciphertext: 'key', webhookEndpointId: 'we_one', webhookSecretCiphertext: 'secret', webhookUrl: 'https://example.com/hook' }));
const booking = () => transaction(tx => reserveGuestPermit(tx, { plate: 'ABC1', make: 'Ford', email: 'a@example.com', mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, startsAt: tx.now, endsAt: new Date(Date.parse(tx.now) + 3600000).toISOString(), holdUntil: new Date(Date.parse(tx.now) + 300000).toISOString(), termsVersion: '2026-12-21' }));
test('a failed settings save changes neither the time zone nor the lot', () => {
  const before = sql('SELECT * FROM properties'); sql('DELETE FROM main.settings WHERE property_id=current_property()');
  expect(() => transaction(tx => saveSettings(tx, settings, 'user_staff'))).toThrow('Parking settings are missing.'); expect(sql('SELECT * FROM properties')).toEqual(before);
});
test('staff cannot rename their property, through settings or directly', () => {
  const submitted = { ...settings, propertyName: 'Bad' }; expect(transaction(tx => saveSettings(tx, submitted, 'user_staff'))).toMatchObject({ propertyName: 'Sense28', timezone: settings.timezone });
  expect(() => sql("UPDATE main.properties SET name='Bad' WHERE id=current_property()")).toThrow('Property write refused');
});
test('saving a changed hourly maximum persists only for the selected property', () => {
  setProperty(101); const before = sql('SELECT * FROM settings'); setProperty(1);
  for (const hourlyMaxHours of [5, 1, 24]) { expect(transaction(tx => saveSettings(tx, { ...settings, hourlyMaxHours, reminderMinutes: 7 }, 'user_staff'))).toMatchObject({ hourlyMaxHours, reminderMinutes: 7, overnightDurations: [1, 2] }); expect(sql('SELECT hourly_max_hours FROM settings')).toEqual([{ hourlyMaxHours }]); setProperty(101); expect(sql('SELECT * FROM settings')).toEqual(before); setProperty(1); }
});
test('the app role can finish setup for its own property only', () => {
  transaction(finishSetup); const first = sql('SELECT setup_completed_at FROM properties'); transaction(finishSetup); expect(sql('SELECT setup_completed_at FROM properties')).toEqual(first); setProperty(101); expect(sql('SELECT setup_completed_at FROM properties')).toEqual([{ setupCompletedAt: null }]);
});
test('does not move an existing member to another property', () => {
  expect(transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'a@example.com', name: null }))).toBe(true); setProperty(101); expect(transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'b@example.com', name: 'Changed' }))).toBe(false); expect(sql('SELECT * FROM staff')).toEqual([]);
});
test('initializes settings only under the member\'s property using its timezone', () => {
  setProperty(101); sql('DELETE FROM main.settings WHERE property_id=current_property()'); transaction(tx => createLot(tx, { capacity: 5, hourlyRateCents: 500, nightlyRateCents: 2000, lotName: 'Lot' }, 'user_a')); expect(sql('SELECT timezone,capacity,lot_name FROM settings')).toEqual([{ timezone: 'America/Los_Angeles', capacity: 5, lotName: 'Lot' }]); setProperty(1); expect(sql<{ capacity: number }>('SELECT capacity FROM settings')[0].capacity).toBe(20);
});
test('does not overwrite an existing lot on a repeated or late submission', () => {
  const before = sql('SELECT * FROM settings'); transaction(tx => createLot(tx, { capacity: 5, hourlyRateCents: 500, nightlyRateCents: 2000, lotName: 'Changed' }, 'user_a')); expect(sql('SELECT * FROM settings')).toEqual(before); expect(sql('SELECT * FROM audit_events')).toEqual([]);
});
test('saves the lot name with its settings', () => { sql('DELETE FROM main.settings WHERE property_id=current_property()'); transaction(tx => createLot(tx, { capacity: 5, hourlyRateCents: 500, nightlyRateCents: 2000, lotName: 'Garage' }, 'user_a')); expect(sql('SELECT lot_name FROM settings')).toEqual([{ lotName: 'Garage' }]); expect(sql('SELECT action FROM audit_events')).toEqual([{ action: 'settings_saved' }]); });
test('adding a property leaves its settings uninitialized and rerunning preserves it', () => {
  const input = { slug: 'new-hotel', name: 'New Hotel', timezone: 'America/Chicago' }; expect(transactionAcrossProperties(tx => addProperty(tx, input))).toBe('created'); expect(transactionAcrossProperties(tx => addProperty(tx, input))).toBe('unchanged'); expect(() => transactionAcrossProperties(tx => addProperty(tx, { ...input, name: 'Different' }))).toThrow('already exists'); expect(transactionAcrossProperties(tx => tx.query('SELECT s.id FROM main.properties p JOIN main.settings s ON s.property_id=p.id WHERE p.slug=$1', [input.slug]))).toEqual([]);
});
test('logos require paired safe types and at most 256 KB', () => {
  for (const logo of [{ bytes: Buffer.alloc(1), type: 'image/svg+xml' }, { bytes: Buffer.alloc(262145), type: 'image/png' }]) expect(() => transactionAcrossProperties(tx => addProperty(tx, { slug: 'logo', name: 'Logo', timezone: 'UTC', logo }))).toThrow();
  const input = { slug: 'logo', name: 'Logo', timezone: 'UTC', logo: { bytes: Buffer.alloc(262144), type: 'image/png' } }; expect(transactionAcrossProperties(tx => addProperty(tx, input))).toBe('created'); expect(transactionAcrossProperties(tx => addProperty(tx, { ...input, name: 'Ignored', logo: { bytes: Buffer.from('new'), type: 'image/webp' } }))).toBe('unchanged'); expect(transactionAcrossProperties(tx => tx.query('SELECT name,logo,logo_type FROM main.properties WHERE slug=$1', ['logo']))).toEqual([{ name: 'Logo', logo: Buffer.from('new'), logoType: 'image/webp' }]);
});
test('saving a key atomically writes a property audit event', () => { expect(key()).toMatchObject({ stripeAccountId: 'acct_one', chargesEnabled: false }); expect(sql('SELECT actor,action FROM audit_events')).toEqual([{ actor: 'user_staff', action: 'stripe_account_saved' }]); });
test("saving property two leaves property one's entire account row unchanged", () => { key(); const before = sql('SELECT * FROM stripe_accounts'); setProperty(101); key({ stripeAccountId: 'acct_two' }); setProperty(1); expect(sql('SELECT * FROM stripe_accounts')).toEqual(before); });
test('a Stripe account cannot be connected to two properties, even with direct SQL', () => { key(); setProperty(101); expect(() => key()).toThrow(expect.objectContaining({ code: 'stripe_account_taken' })); expect(sql('SELECT * FROM stripe_accounts')).toEqual([]); expect(sql('SELECT * FROM audit_events')).toEqual([]); });
test.each(['pending', 'paid', 'void', 'refund_due'])('a %s Stripe order permanently locks the account', status => { key(); booking(); sql('UPDATE main.orders SET status=$1 WHERE property_id=current_property()', [status]); expect(() => key({ stripeAccountId: 'acct_new' })).toThrow(expect.objectContaining({ code: 'stripe_account_locked' })); expect(key({ ciphertext: 'rotated' })).toMatchObject({ stripeAccountId: 'acct_one' }); });
test('accounts may change before the first Stripe order', () => { key(); expect(key({ stripeAccountId: 'acct_new' })).toMatchObject({ stripeAccountId: 'acct_new' }); });
test('two readiness fetches resolving in reverse order keep the newer result', () => {
  key(); webhook(); const newer = '2099-01-02T00:00:00.000Z', older = '2099-01-01T00:00:00.000Z';
  expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: newer, chargesEnabled: true, disabledReason: null }))).toEqual({ was: false, now: true }); const before = sql('SELECT * FROM stripe_accounts');
  expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: older, chargesEnabled: false, disabledReason: 'restricted' }))).toBeUndefined(); transaction(tx => recordStripeReadinessFailure(tx, older)); expect(sql('SELECT * FROM stripe_accounts')).toEqual(before); key({ checkedAt: older }); expect(sql('SELECT charges_enabled,readiness_checked_at FROM stripe_accounts')).toEqual([{ chargesEnabled: true, readinessCheckedAt: newer }]);
});
test('moving the same Stripe account from a test key to a live key replaces its webhook', () => { key(); webhook(); key({ livemode: true }); expect(sql('SELECT webhook_endpoint_id,webhook_secret_ciphertext,webhook_url,charges_enabled FROM stripe_accounts')).toEqual([{ webhookEndpointId: null, webhookSecretCiphertext: null, webhookUrl: null, chargesEnabled: false }]); });
test('removal deletes exactly that person\'s login and staff row and audits it', () => {
  transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'A@example.com', name: null })); expect(transactionAcrossProperties(tx => removeStaff(tx, 'a@EXAMPLE.com'))).toEqual(['Sense28']); expect(sql('SELECT * FROM staff')).toEqual([]); expect(sql('SELECT actor,action,details FROM audit_events WHERE action=$1', ['staff_removed'])).toEqual([{ actor: 'owner', action: 'staff_removed', details: { userId: 'user_a', email: 'a@example.com' } }]); expect(transactionAcrossProperties(tx => removeStaff(tx, 'a@example.com'))).toEqual([]); expect(transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'a@example.com', name: null }))).toBe(true);
});
test('permits and refunds the person made stay, with the staff link cleared', () => {
  transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'a@example.com', name: null })); const { permitId, orderId } = booking(); sql('UPDATE main.permits SET created_by=$1 WHERE id=$2', ['user_a', permitId]); sql("INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,staff_id,created_at,property_id) VALUES ('refund',$1,100,'pending','Reason','user_a',$2,current_property())", [orderId, new Date().toISOString()]);
  setProperty(101); const before = sql('SELECT * FROM permits'); setProperty(1); transactionAcrossProperties(tx => removeStaff(tx, 'a@example.com')); expect(sql('SELECT created_by FROM permits')).toEqual([{ createdBy: null }]); expect(sql('SELECT staff_id FROM refunds')).toEqual([{ staffId: null }]); setProperty(101); expect(sql('SELECT * FROM permits')).toEqual(before);
});
test.each([0, 1])('account switch races first Stripe order with writer %s first', async first => {
  key(); const signal = new SharedArrayBuffer(12); const workers = [0, 1].map(index => new Worker(new URL('./property-race-worker.ts', import.meta.url), { workerData: { file: db.file, signal, index, first }, execArgv: ['--require', './scripts/local-runtime.cjs', '--conditions=react-server', '--import', 'tsx'] }));
  const results = await Promise.all(workers.map(w => new Promise<string>((resolve, reject) => { let result: string; w.on('message', m => { result = m; }); w.on('error', reject); w.on('exit', code => code ? reject(new Error(`exit ${code}`)) : resolve(result)); })));
  expect(results).toEqual(first === 0 ? ['saved', 'ordered'] : ['stripe_account_locked', 'ordered']); expect(sql('SELECT stripe_account_id FROM stripe_accounts')).toEqual([{ stripeAccountId: first === 0 ? 'acct_new' : 'acct_one' }]); expect(() => key({ stripeAccountId: 'acct_last' })).toThrow('stripe_account_locked');
});


test('property 101 cannot see or change property 1 through any property record function', () => {
  key(); webhook(); transaction(tx => joinProperty(tx, { userId: 'user_one', email: 'one@example.com', name: 'One' }));
  const snapshot = () => transaction(tx => ['properties', 'settings', 'staff', 'stripe_accounts', 'audit_events', 'permits', 'orders', 'refunds'].map(table => tx.query(`SELECT * FROM ${table}`)));
  const before = snapshot(); setProperty(101);
  expect(sql('SELECT * FROM stripe_accounts')).toEqual([]); expect(sql('SELECT * FROM staff')).toEqual([]);
  transaction(tx => { saveSettings(tx, settings, 'user_other'); createLot(tx, { capacity: 1, hourlyRateCents: 50, nightlyRateCents: 50, lotName: 'Other' }, 'user_other'); finishSetup(tx); });
  expect(transaction(tx => joinProperty(tx, { userId: 'user_one', email: 'changed@example.com', name: null }))).toBe(false);
  expect(transaction(tx => saveStripeWebhook(tx, { ciphertext: 'key', webhookEndpointId: 'bad', webhookSecretCiphertext: 'bad', webhookUrl: 'https://bad.example' }))).toBe(false);
  expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2099-01-01T00:00:00.000Z', chargesEnabled: false, disabledReason: 'bad' }))).toBeUndefined();
  transaction(tx => recordStripeReadinessFailure(tx, '2099-01-01T00:00:00.000Z'));
  expect(() => key()).toThrow(expect.objectContaining({ code: 'stripe_account_taken' }));
  expect(() => transaction(tx => removeStaff(tx, 'one@example.com'))).toThrow();
  expect(() => transaction(tx => addProperty(tx, { slug: 'sense28', name: 'Changed', timezone: 'UTC' }))).toThrow();
  setProperty(1); expect(snapshot()).toEqual(before);
});
test('same-account key rotation keeps payments open with readiness and account events in flight', () => {
  key(); webhook(); transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2098-01-01T00:00:00.000Z', chargesEnabled: true, disabledReason: null }));
  const before = sql('SELECT webhook_endpoint_id,webhook_secret_ciphertext,webhook_url FROM stripe_accounts');
  expect(key({ ciphertext: 'rotated', checkedAt: '2099-01-01T00:00:00.000Z' })).toMatchObject({ chargesEnabled: true, detailsReason: null });
  expect(transaction(tx => saveStripeWebhook(tx, { ciphertext: 'key', webhookEndpointId: 'stale', webhookSecretCiphertext: 'stale', webhookUrl: 'https://stale.example' }))).toBe(false);
  expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2098-06-01T00:00:00.000Z', chargesEnabled: false, disabledReason: 'restricted' }))).toBeUndefined();
  transaction(tx => recordStripeReadinessFailure(tx, '2098-06-01T00:00:00.000Z'));
  expect(sql('SELECT webhook_endpoint_id,webhook_secret_ciphertext,webhook_url FROM stripe_accounts')).toEqual(before);
  expect(sql('SELECT charges_enabled,readiness_checked_at FROM stripe_accounts')).toEqual([{ chargesEnabled: true, readinessCheckedAt: '2099-01-01T00:00:00.000Z' }]);
});
test('account updates persist readiness and report only the restriction transition', () => {
  key(); webhook(); const check = (checkedAt: string, chargesEnabled: boolean, disabledReason: string | null) => transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt, chargesEnabled, disabledReason }));
  expect(check('2099-01-01T00:00:00.000Z', true, null)).toEqual({ was: false, now: true });
  expect(check('2099-01-02T00:00:00.000Z', false, 'restricted')).toEqual({ was: true, now: false });
  expect(check('2099-01-03T00:00:00.000Z', false, 'restricted')).toEqual({ was: false, now: false });
  expect(check('2099-01-03T00:00:00.000Z', true, null)).toBeUndefined();
});
test('a failed readiness check waits five minutes before retrying', () => {
  key(); transaction(tx => recordStripeReadinessFailure(tx, '2099-01-01T00:00:00.000Z'));
  expect(sql('SELECT readiness_checked_at FROM stripe_accounts')).toEqual([{ readinessCheckedAt: '2099-01-01T00:00:00.000Z' }]);
});
test('adding and replacing a logo is idempotent and preserves existing property details', () => {
  const input = { slug: 'branded', name: 'Branded', timezone: 'UTC', logo: { bytes: Buffer.from('png'), type: 'image/png' } };
  expect(transactionAcrossProperties(tx => addProperty(tx, input))).toBe('created'); expect(transactionAcrossProperties(tx => addProperty(tx, input))).toBe('unchanged');
  const replacement = { bytes: Buffer.from('jpeg'), type: 'image/jpeg' };
  expect(transactionAcrossProperties(tx => addProperty(tx, { ...input, name: 'Ignored', timezone: 'America/Chicago', logo: replacement }))).toBe('unchanged');
  expect(transactionAcrossProperties(tx => addProperty(tx, { slug: input.slug, name: input.name, timezone: input.timezone }))).toBe('unchanged');
  expect(transactionAcrossProperties(tx => tx.query('SELECT name,timezone,logo,logo_type FROM main.properties WHERE slug=$1', [input.slug]))).toEqual([{ name: input.name, timezone: input.timezone, logo: replacement.bytes, logoType: replacement.type }]);
});
test('logos reject an unpaired type or bytes', () => {
  for (const params of [[Buffer.from('png'), null], [null, 'image/png']]) expect(() => transactionAcrossProperties(tx => tx.query('UPDATE main.properties SET logo=$1,logo_type=$2 WHERE id=101', params))).toThrow();
});
test('a failed settings statement rolls back both timezone and audit', () => {
  const before = sql('SELECT * FROM settings'); const property = sql('SELECT * FROM properties');
  expect(() => transaction(tx => saveSettings(tx, { ...settings, capacity: -1 }, 'user_staff'))).toThrow();
  expect(sql('SELECT * FROM settings')).toEqual(before); expect(sql('SELECT * FROM properties')).toEqual(property); expect(sql('SELECT * FROM audit_events')).toEqual([]);
});


test('an older restricted account event cannot close a working lot', () => {
  key(); webhook(); transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2099-01-02T00:00:00.000Z', chargesEnabled: true, disabledReason: null }));
  expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2099-01-01T00:00:00.000Z', chargesEnabled: false, disabledReason: 'restricted' }))).toBeUndefined();
  expect(sql('SELECT charges_enabled,details_reason FROM stripe_accounts')).toEqual([{ chargesEnabled: true, detailsReason: null }]);
});
test('any Stripe order permanently blocks an account switch but permits key rotation', () => {
  key(); booking(); expect(() => key({ stripeAccountId: 'acct_new' })).toThrow(expect.objectContaining({ code: 'stripe_account_locked' }));
  expect(key({ ciphertext: 'rotated' })).toMatchObject({ stripeAccountId: 'acct_one' });
});
test('direct SQL enforces one Stripe account per property', () => {
  key(); setProperty(101); expect(() => sql(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,updated_at)
 VALUES(current_property(),'other',0,'acct_one',$1)`, ['2099-01-01T00:00:00.000Z'])).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: stripe_accounts.stripe_account_id' }));
});
test('scoped first-time settings use property timezone and defaults without overwriting a saved lot', () => {
  setProperty(101);
  sql('DELETE FROM main.settings WHERE property_id=current_property()');
  transaction(tx => createLot(tx, { capacity: 8, hourlyRateCents: 300, nightlyRateCents: 2000, lotName: 'Public lot' }, 'user_staff'));
  expect(sql('SELECT timezone,capacity,hourly_rate_cents,nightly_rate_cents,reminder_minutes,hourly_max_hours,overnight_durations FROM settings')).toEqual([{ timezone: 'America/Los_Angeles', capacity: 8, hourlyRateCents: 300, nightlyRateCents: 2000, reminderMinutes: 30, hourlyMaxHours: 12, overnightDurations: [1, 2, 3, 4, 5, 7] }]);
  const before = sql('SELECT * FROM settings'); transaction(tx => createLot(tx, { capacity: 50, hourlyRateCents: 500, nightlyRateCents: 3000, lotName: 'Other' }, 'user_staff')); expect(sql('SELECT * FROM settings')).toEqual(before);
});
test('removal clears every row for that email, at any property', () => {
  transaction(tx => joinProperty(tx, { userId: 'user_old', email: 'a@example.com', name: null })); setProperty(101); transaction(tx => joinProperty(tx, { userId: 'user_new', email: 'A@example.com', name: null })); transaction(tx => joinProperty(tx, { userId: 'user_kept', email: 'b@example.com', name: null }));
  expect(transactionAcrossProperties(tx => removeStaff(tx, ' A@example.com '))).toHaveLength(2);
  expect(transactionAcrossProperties(tx => tx.query('SELECT user_id FROM main.staff'))).toEqual([{ userId: 'user_kept' }]);
  expect(transactionAcrossProperties(tx => tx.query("SELECT property_id FROM main.audit_events WHERE action='staff_removed' ORDER BY property_id"))).toEqual([{ propertyId: 1 }, { propertyId: 101 }]);
});
test('a new key needs a fresh webhook check before guests can pay', () => {
  key(); expect(transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: '2099-01-01T00:00:00.000Z', chargesEnabled: true, disabledReason: null }))).toEqual({ was: false, now: false });
  expect(sql('SELECT details_reason FROM stripe_accounts')).toEqual([{ detailsReason: 'Webhook not registered yet' }]);
  webhook(); const at = (n: number) => `2099-02-0${n}T00:00:00.000Z`; const check = (n: number, disabledReason: string | null, stripeAccountId = 'acct_one') => transaction(tx => recordStripeReadiness(tx, { stripeAccountId, checkedAt: at(n), chargesEnabled: false, disabledReason }));
  expect(check(1, null)).toEqual({ was: false, now: true }); expect(check(2, 'past_due')).toEqual({ was: true, now: false }); expect(check(3, null, 'acct_other')).toBeUndefined();
  key({ livemode: true }); webhook(); expect(check(4, null)).toEqual({ was: false, now: false });
});
const account = () => sql('SELECT stripe_account_id,charges_enabled,details_reason,webhook_endpoint_id,webhook_secret_ciphertext,webhook_url,readiness_checked_at FROM stripe_accounts')[0];
const at = (day: number) => `2099-03-0${day}T00:00:00.000Z`;
const check = (day: number, disabledReason: string | null = null) => transaction(tx => recordStripeReadiness(tx, { stripeAccountId: 'acct_one', checkedAt: at(day), chargesEnabled: disabledReason === null, disabledReason }));
test('each notice setting is saved as given', () => {
  expect(transaction(tx => saveSettings(tx, { ...settings, notifyExpiring: false, notifyExpired: true }, 'user_staff'))).toMatchObject({ notifyExpiring: false, notifyExpired: true });
  expect(sql('SELECT actor,action,details FROM audit_events')).toEqual([{ actor: 'user_staff', action: 'settings_saved', details: {} }]);
});
test('joining is recorded once, with the email', () => {
  for (const joined of [true, false]) expect(transaction(tx => joinProperty(tx, { userId: 'user_a', email: 'a@example.com', name: null }))).toBe(joined);
  expect(sql('SELECT actor,action,details FROM audit_events')).toEqual([{ actor: 'user_a', action: 'staff_joined', details: { email: 'a@example.com' } }]);
});
test('desk payments do not lock the Stripe account, and a new account starts without the old webhook', () => {
  key(); webhook(); check(1); booking();
  sql("UPDATE main.orders SET method='offline' WHERE property_id=current_property()");
  key({ stripeAccountId: 'acct_new' });
  expect(account()).toEqual({ stripeAccountId: 'acct_new', chargesEnabled: false, detailsReason: 'Webhook not registered yet', webhookEndpointId: null, webhookSecretCiphertext: null, webhookUrl: null, readinessCheckedAt: null });
});
test('saving a key again keeps the newest Stripe answer, and a tie keeps the stored one', () => {
  key({ checkedAt: at(1) });
  key({ checkedAt: at(1) });
  expect(account()).toMatchObject({ chargesEnabled: false, detailsReason: 'Webhook not registered yet' });
  webhook(); check(2, 'past_due');
  key({ checkedAt: at(2) });
  expect(account()).toMatchObject({ chargesEnabled: false, detailsReason: 'past_due', readinessCheckedAt: at(2) });
  key({ checkedAt: at(3) });
  expect(account()).toMatchObject({ chargesEnabled: true, detailsReason: null, readinessCheckedAt: at(3) });
  key({ checkedAt: at(4), chargesEnabled: false, disabledReason: 'rejected' });
  expect(account()).toMatchObject({ chargesEnabled: false, detailsReason: 'rejected', readinessCheckedAt: at(4) });
});
test('a changed site address is saved only while the same key is stored', () => {
  key(); webhook();
  const move = (ciphertext: string) => transaction(tx => saveStripeWebhook(tx, { ciphertext, webhookUrl: 'https://new.example/hook' }));
  expect(move('stale')).toBe(false);
  expect(account()).toMatchObject({ webhookUrl: 'https://example.com/hook' });
  expect(move('key')).toBe(true);
  expect(account()).toMatchObject({ webhookUrl: 'https://new.example/hook', webhookEndpointId: 'we_one', webhookSecretCiphertext: 'secret' });
});
test('adding a property again with another time zone is refused', () => {
  const add = (timezone: string) => transactionAcrossProperties(tx => addProperty(tx, { slug: 'zone', name: 'Zone', timezone }));
  add('UTC');
  expect(() => add('America/Chicago')).toThrow('already exists');
});
