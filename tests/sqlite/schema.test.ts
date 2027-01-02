import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

const at = '2026-12-31T06:04:13.000Z';
const later = '2027-01-01T06:04:13.000Z';
type Row = Record<string, string | number | Buffer | null>;
const rows: Record<string, Row> = {
  properties: { id: 1, slug: 'a', name: 'Hotel', timezone: 'UTC', created_at: at },
  settings: { id: 1, property_id: 1, capacity: 10, hourly_rate_cents: 100, nightly_rate_cents: 200, timezone: 'UTC' },
  staff: { user_id: 'staff1', property_id: 1, email: 'staff@example.com' },
  permits: { id: 'permit1', property_id: 1, code: 'CODE1', plate: 'ABC123', make: 'Ford', email: 'a@example.com', mode: 'hourly', status: 'active', source: 'online', starts_at: at, ends_at: later, created_at: at },
  orders: { id: 'order1', property_id: 1, permit_id: 'permit1', kind: 'initial', method: 'stripe', quantity: 1, mode: 'hourly', unit_rate_cents: 100, amount_cents: 100, new_ends_at: later, status: 'paid', created_at: at, terms_version: 'v1', terms_accepted_at: at, stripe_session_id: 'session1' },
  refunds: { id: 'refund1', property_id: 1, order_id: 'order1', amount_cents: 1, status: 'pending', reason: 'requested', created_at: at, stripe_refund_id: 'refund-stripe1' },
  notifications: { id: 'notification1', property_id: 1, permit_id: 'permit1', kind: 'confirmation', dedupe_key: 'dedupe1', next_attempt_at: at, created_at: at },
  audit_events: { id: 'event1', property_id: 1, actor: 'staff', action: 'settings_saved', created_at: at },
  stripe_accounts: { property_id: 1, secret_key_ciphertext: 'ciphertext', livemode: 0, updated_at: at, stripe_account_id: 'acct1' },
  incident_alert_limits: { property_id: 1, kind: 'failure', fingerprint: 'fingerprint1', last_posted_at: at },
};
let db: Database.Database;
let directory: string;
function insert(table: string, row: Row) {
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
}
function update(table: string, values: Row) {
  db.prepare(`UPDATE ${table} SET ${Object.keys(values).map(c => `${c}=?`).join(',')}`).run(...Object.values(values));
}
type Case = { name: string; run: () => void; message?: string; code?: string; unique?: string; fk?: string };
const cases: Case[] = [];
function check(table: string, name: string, values: Row[]) {
  for (const [i, value] of values.entries()) cases.push({ name: `${name}:${i}`, message: name, run: () => update(table, value) });
}
const range = (table: string, column: string, name: string, min = 0, max = 2147483647) => check(table, name, [{ [column]: min - 1 }, { [column]: max + 1 }]);
check('properties', 'properties_name_check', [{ name: '' }, { name: ' ' }, { name: 'a'.repeat(161) }]);
check('properties', 'properties_slug_check', ['A', '-a', 'a-', 'a--b', 'a_b'].map(slug => ({ slug })));
// Empty slugs also violate the syntax check; the independent upper boundary proves the length check.
check('properties', 'properties_slug_length_check', [{ slug: 'a'.repeat(64) }]);
check('properties', 'properties_slug_reserved_check', [{ slug: 'staff' }]);
check('properties', 'properties_logo_check', [{ logo_type: 'image/png' }, { logo: Buffer.from('a') }, { logo: Buffer.from('a'), logo_type: 'x' }, { logo: Buffer.alloc(262145), logo_type: 'image/png' }]);
range('settings', 'capacity', 'settings_capacity_check');
range('settings', 'hourly_rate_cents', 'settings_hourly_rate_cents_check');
range('settings', 'nightly_rate_cents', 'settings_nightly_rate_cents_check');
range('settings', 'reminder_minutes', 'settings_reminder_minutes_check');
range('settings', 'hourly_max_hours', 'hourly_max_hours_range', 1, 24);
check('settings', 'settings_lot_name_check', [{ lot_name: '' }, { lot_name: ' ' }, { lot_name: 'a'.repeat(161) }]);
check('settings', 'settings_check2', [{ id: 2 }]);
check('settings', 'settings_check1', ['[0]', '[-1]', '["1"]', '[1.5]', '{}', 'x', '[]'].map(overnight_durations => ({ overnight_durations })));
check('permits', 'permits_check', [{ ends_at: at }]);
check('permits', 'permits_plate_check', ['', 'abc', 'AB-C', ...[' ', '\t', '\n', '\v', '\f', '\r'].map(s => `AB${s}C`)].map(plate => ({ plate })));
for (const [table, column, name] of [
  ['permits','mode','permits_mode_check'], ['permits','status','permits_status_check'], ['permits','source','permits_source_check'],
  ['orders','kind','orders_kind_check'], ['orders','method','orders_method_check'], ['orders','mode','orders_mode_check'], ['orders','status','orders_status_check'],
  ['refunds','status','refunds_status_check'], ['notifications','kind','notifications_kind_check'], ['notifications','status','notifications_status_check'],
]) check(table, name, [{ [column]: 'invalid', ...(table === 'orders' && column === 'kind' ? { previous_ends_at: at } : {}) }]);
range('orders', 'amount_cents', 'orders_amount_cents_check');
range('orders', 'unit_rate_cents', 'orders_unit_rate_cents_check');
range('orders', 'quantity', 'orders_quantity_check', 1);
range('refunds', 'amount_cents', 'refunds_amount_cents_check', 1);
range('notifications', 'attempts', 'notifications_attempts_check', 0, 5);
range('incident_alert_limits', 'suppressed_count', 'incident_alert_limits_suppressed_count_range');
check('orders', 'orders_check', [{ kind: 'extension', previous_ends_at: null }, { kind: 'extension', previous_ends_at: later }]);
check('orders', 'initial_order_terms', [{ terms_version: null }, { terms_version: '' }, { terms_accepted_at: null }]);
check('audit_events', 'audit_events_subject_check', [{ permit_id: 'permit1' }, { action: 'permit_changed' }]);
check('audit_events', 'audit_events_details_json', ['x', '[]', 'null', '1'].map(details => ({ details })));
const timestamps: Record<string, string[]> = {
  properties: ['created_at','cron_finished_at','setup_completed_at'],
  permits: ['starts_at','ends_at','created_at','cancelled_at'],
  orders: ['previous_ends_at','new_ends_at','hold_expires_at','paid_at','created_at','last_stripe_check_at','stripe_session_closed_at','terms_accepted_at'],
  refunds: ['created_at','last_stripe_check_at'], notifications: ['next_attempt_at','locked_at','sent_at','created_at'],
  audit_events: ['created_at'], stripe_accounts: ['updated_at','readiness_checked_at'], incident_alert_limits: ['last_posted_at','delivered_at'],
};
for (const [table, columns] of Object.entries(timestamps)) for (const column of columns) {
  for (const bad of ['2026-12-31 06:04:13','2026-12-31T06:04:13Z','2026-12-31T06:04:13.000+00:00','2026-02-30T00:00:00.000Z','']) {
    cases.push({ name: `${table}_${column}_utc:${bad}`, message: `${table}_${column}_utc`, run: () => {
      // Avoid the independent end-after-start rule masking the timestamp check.
      if (table === 'permits' && column === 'ends_at') update(table, { starts_at: '0001-01-01T00:00:00.000Z' });
      update(table, { [column]: bad });
    } });
  }
}
for (const [table, columns] of Object.entries({ settings: ['hourly_enabled','overnight_enabled','notify_expiring','notify_expired'], stripe_accounts: ['livemode','charges_enabled'] })) {
  for (const column of columns) check(table, `${table}_${column}_bool`, [{ [column]: -1 }, { [column]: 2 }]);
}
const uniqueRules: [string, string, string[]][] = [
  ['properties','properties_pkey',['id']], ['properties','properties_slug_key',['slug']],
  ['settings','settings_pkey',['id']], ['settings','settings_property_id_key',['property_id']],
  ['staff','staff_pkey',['user_id']], ['staff','staff_user_id_property_id_key',['user_id','property_id']],
  ['permits','permits_pkey',['id']], ['permits','permits_code_key',['code']], ['permits','permits_id_property_id_key',['id','property_id']],
  ['orders','orders_pkey',['id']], ['orders','orders_stripe_session_id_key',['stripe_session_id']], ['orders','orders_id_property_id_key',['id','property_id']],
  ['refunds','refunds_pkey',['id']], ['refunds','refunds_stripe_refund_id_key',['stripe_refund_id']],
  ['notifications','notifications_pkey',['id']], ['notifications','notifications_dedupe_key_key',['dedupe_key']],
  ['audit_events','audit_events_pkey',['id']], ['stripe_accounts','stripe_accounts_pkey',['property_id']],
  ['stripe_accounts','stripe_accounts_account_unique',['stripe_account_id']],
  ['incident_alert_limits','incident_alert_limits_pkey',['property_id','kind','fingerprint']],
];
for (const [table, name, columns] of uniqueRules) cases.push({ name, unique: `${table}:${columns.join(',')}`, run: () => {
  const row = { ...rows[table] };
  if (table === 'properties') { row.id = 3; row.slug = 'second'; }
  if (typeof row.id === 'string') row.id = 'second';
  if (table === 'staff') row.user_id = 'second';
  if (table === 'permits') row.code = 'SECOND';
  if (table === 'orders') row.stripe_session_id = 'session2';
  if (table === 'refunds') row.stripe_refund_id = 'refund2';
  if (table === 'notifications') row.dedupe_key = 'dedupe2';
  if (table === 'stripe_accounts' && columns[0] === 'stripe_account_id') row.property_id = 2;
  for (const column of columns) row[column] = rows[table][column];
  insert(table, row);
}, code: table === 'properties' && columns[0] === 'id' ? 'SQLITE_CONSTRAINT_PRIMARYKEY' : undefined });
const foreignRules: [string, string[]][] = [
  ['settings',['property_id']], ['staff',['property_id']], ['permits',['property_id']], ['permits',['created_by','property_id']],
  ['orders',['property_id']], ['orders',['permit_id','property_id']], ['refunds',['property_id']], ['refunds',['order_id','property_id']], ['refunds',['staff_id','property_id']],
  ['notifications',['property_id']], ['notifications',['permit_id','property_id']], ['audit_events',['property_id']], ['audit_events',['permit_id','property_id']],
  ['stripe_accounts',['property_id']], ['incident_alert_limits',['property_id']],
];
for (const [table, columns] of foreignRules) cases.push({ name: `${table}_${columns.join('_')}_fkey`, fk: `${table}:${columns.join(',')}`, code: 'SQLITE_CONSTRAINT_FOREIGNKEY', run: () => {
  const column = columns[0];
  if (column === 'property_id') {
    // Parent deletion isolates the property FK even where a composite FK shares it.
    db.exec('DELETE FROM refunds; DELETE FROM notifications; DELETE FROM audit_events; DELETE FROM orders; DELETE FROM permits; DELETE FROM staff; DELETE FROM settings; DELETE FROM stripe_accounts; DELETE FROM incident_alert_limits;');
    const row: Row = { ...rows[table], property_id: 999 };
    if (table === 'settings') row.id = 999;
    insert(table, row);
  } else {
    if (table === 'audit_events') update(table, { action: 'permit_changed', permit_id: 'permit1' });
    update(table, { [column]: 'missing' });
  }
} });

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'parking-schema-'));
  db = new Database(join(directory, 'parking.sqlite'));
  db.pragma('foreign_keys = ON');
  migrate(drizzle(db), { migrationsFolder: resolve('drizzle') });
  for (const [table, row] of Object.entries(rows)) insert(table, row);
  insert('properties', { ...rows.properties, id: 2, slug: 'the-palm-2' });
});
afterAll(() => { db?.close(); if (directory) rmSync(directory, { recursive: true, force: true }); });
for (const c of cases) test(c.name, () => {
  db.exec('SAVEPOINT bad_write');
  try {
    let error: unknown;
    try { c.run(); } catch (caught) { error = caught; }
    expect(error, c.name).toBeInstanceOf(Error);
    if (c.message) expect((error as Error).message).toContain(c.message);
    if (c.fk || c.code) expect((error as { code: string }).code).toBe(c.code);
    if (c.unique) {
      const table = c.unique.split(':')[0];
      expect((error as Error).message).toMatch(new RegExp(`UNIQUE constraint failed: ${table}\\.`));
      // settings.property_id uniqueness follows from id=property_id and the primary key.
      const reportedColumns = c.name === 'settings_property_id_key' ? ['id'] : c.unique.split(':')[1].split(',');
      for (const column of reportedColumns) expect((error as Error).message).toContain(`${table}.${column}`);
    }
  } finally { db.exec('ROLLBACK TO bad_write; RELEASE bad_write'); }
});
test('every named constraint, unique index, primary key and FK has a rejection case', () => {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations'").all() as { name: string; sql: string }[];
  for (const { name, sql } of tables) {
    for (const match of sql.matchAll(/CONSTRAINT\s+(\w+)\s+(CHECK|UNIQUE|FOREIGN KEY|PRIMARY KEY)/gi)) {
      expect(cases.some(c => c.message === match[1] || c.name === match[1]), match[1]).toBe(true);
    }
    const primary = (db.pragma(`table_info(${name})`) as { name: string; pk: number }[]).filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => c.name);
    expect(cases.some(c => c.unique === `${name}:${primary.join(',')}`), `${name} primary key`).toBe(true);
    const indexes = db.pragma(`index_list(${name})`) as { name: string; unique: number; origin: string }[];
    const primaryInfo = (db.pragma(`table_info(${name})`) as { name: string; type: string; pk: number }[]).filter(c => c.pk);
    const rowidKey = primaryInfo.length === 1 && primaryInfo[0].type === 'INTEGER';
    const expectedUnique = uniqueRules.filter(([table, , columns]) => table === name && !(rowidKey && columns.length === 1 && columns[0] === primaryInfo[0].name));
    expect(indexes.filter(i => i.unique)).toHaveLength(expectedUnique.length);
    for (const index of indexes.filter(i => i.unique)) {
      if (index.origin === 'c') expect(cases.some(c => c.name === index.name), index.name).toBe(true);
      const columns = (db.pragma(`index_info(${index.name})`) as { name: string }[]).map(c => c.name);
      expect(cases.some(c => c.unique === `${name}:${columns.join(',')}`), index.name).toBe(true);
    }
    const fks = db.pragma(`foreign_key_list(${name})`) as { id: number; seq: number; from: string }[];
    for (const id of new Set(fks.map(f => f.id))) {
      const columns = fks.filter(f => f.id === id).sort((a,b) => a.seq-b.seq).map(f => f.from);
      expect(cases.some(c => c.fk === `${name}:${columns.join(',')}`), `${name} FK ${columns}`).toBe(true);
    }
  }
  expect(tables).toHaveLength(10);
});
test('accepts required good values, nullable times, JSON objects and second NULL Stripe account', () => {
  db.exec('SAVEPOINT good_write');
  try {
    update('settings', { overnight_durations: '[1,10,30]' });
    update('settings', { overnight_enabled: 0, overnight_durations: '[]' });
    update('properties', { logo: Buffer.alloc(262144), logo_type: 'image/png' });
    update('audit_events', { details: '{"ok":true}' });
    update('orders', { method: 'offline' });
    update('stripe_accounts', { stripe_account_id: null });
    insert('stripe_accounts', { ...rows.stripe_accounts, property_id: 2, stripe_account_id: null });
    for (const [table, columns] of Object.entries(timestamps)) for (const column of columns) {
      const info = db.pragma(`table_info(${table})`) as { name: string; notnull: number }[];
      if (!info.find(c => c.name === column)?.notnull) update(table, { [column]: null });
    }
  } finally { db.exec('ROLLBACK TO good_write; RELEASE good_write'); }
});
test('every application table is STRICT and refuses text in an integer column', () => {
  const tables = db.pragma('table_list') as { name: string; strict: number }[];
  for (const table of tables.filter(t => !t.name.startsWith('sqlite_') && t.name !== '__drizzle_migrations')) expect(table.strict).toBe(1);
  expect(() => update('settings', { capacity: 'not a number' })).toThrow(/cannot store TEXT value in INTEGER column settings.capacity/);
});
test('a deleted highest property id is never reused', () => {
  db.exec('SAVEPOINT identity');
  try {
    const row: Row = { ...rows.properties, slug: 'third' }; delete row.id;
    const first = insertProperty(row);
    db.prepare('DELETE FROM properties WHERE id=?').run(first);
    expect(insertProperty(row)).toBeGreaterThan(first);
  } finally { db.exec('ROLLBACK TO identity; RELEASE identity'); }
});
function insertProperty(row: Row) {
  const columns = Object.keys(row);
  return Number(db.prepare(`INSERT INTO properties (${columns}) VALUES (${columns.map(() => '?')})`).run(...Object.values(row)).lastInsertRowid);
}
