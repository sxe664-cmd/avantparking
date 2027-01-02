import 'server-only';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { camelRows, currentPropertyId } from './db';
import { AppError } from './server/errors';

export type SqlValue = string | number | boolean | null | Buffer;
export type Tx = { now: string; query<T>(sql: string, params?: SqlValue[]): T[] };
let db: Database.Database | undefined;
let scope: number | 'across' | undefined;
const decoders: Record<string, (value: unknown) => unknown> = {
  'settings.hourly_enabled': Boolean,
  'settings.overnight_enabled': Boolean,
  'settings.notify_expiring': Boolean,
  'settings.notify_expired': Boolean,
  'stripe_accounts.livemode': Boolean,
  'stripe_accounts.charges_enabled': Boolean,
  'settings.overnight_durations': value => JSON.parse(value as string),
  'audit_events.details': value => JSON.parse(value as string),
};
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function openDatabase(file: string): void {
  if (db) throw new Error('The database is already open.');
  const connection = new Database(file);
  try {
    connection.pragma('journal_mode=WAL');
    // better-sqlite3 uses NORMAL in WAL mode, where a power cut can lose a payment already confirmed to Stripe.
    connection.pragma('synchronous=FULL');
    connection.pragma('foreign_keys=ON');
    // Without this, REPLACE deletes the old row without firing its property guard.
    connection.pragma('recursive_triggers=ON');
    migrate(drizzle(connection), { migrationsFolder: 'drizzle' });
    connection.function('current_property', () => {
      if (scope === undefined || scope === 'across') throw new Error('A property transaction is required.');
      return scope;
    });
    connection.function('write_allowed', (property: unknown) => {
      if (scope === undefined) throw new Error('A transaction is required.');
      return Number(scope === 'across' || scope === property);
    });
    connection.function('across_properties', () => Number(scope === 'across'));
    // Every table is guarded, so one added later is too. Reads use the view; writes name main.<table> and the trigger checks the row.
    const tables = connection.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'__drizzle_migrations'").all() as { name: string }[];
    for (const { name } of tables) {
      const columns = connection.prepare(`PRAGMA main.table_info(${quote(name)})`).all() as { name: string }[];
      const key = name === 'properties' ? 'id' : 'property_id';
      if (!columns.some(column => column.name === key)) throw new Error(`Table ${name} has no property key.`);
      const table = quote(name);
      connection.exec(`CREATE TEMP VIEW ${table} AS SELECT * FROM main.${table} WHERE ${quote(key)}=current_property()`);
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const checks = [event !== 'INSERT' && `NOT write_allowed(OLD.${quote(key)})`, event !== 'DELETE' && `NOT write_allowed(NEW.${quote(key)})`].filter(Boolean);
        if (name === 'properties') {
          checks.push(event === 'UPDATE'
            ? `(NOT across_properties() AND (${columns.filter(c => !['timezone', 'setup_completed_at'].includes(c.name)).map(c => `OLD.${quote(c.name)} IS NOT NEW.${quote(c.name)}`).join(' OR ')}))`
            : 'NOT across_properties()');
        }
        connection.exec(`CREATE TEMP TRIGGER ${quote(`${name}_${event}_scope`)} BEFORE ${event} ON main.${table}
          WHEN ${checks.join(' OR ')} BEGIN SELECT RAISE(ABORT,'Property write refused'); END`);
      }
    }
    db = connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function closeDatabase(): void {
  if (scope !== undefined) throw new Error('A transaction is running.');
  db?.close();
  db = undefined;
}

export function transaction<T>(fn: (tx: Tx) => T extends PromiseLike<unknown> ? never : T): T {
  const property = currentPropertyId();
  if (property === undefined) throw new AppError('configuration_error', 'No property is set for this request.');
  return run(property, fn);
}

export function transactionAcrossProperties<T>(fn: (tx: Tx) => T extends PromiseLike<unknown> ? never : T): T {
  return run('across', fn);
}

// Opened by the first transaction, so a build never touches the file.
function openConfigured(): void {
  const file = process.env.DATABASE_FILE;
  if (!file) throw new AppError('configuration_error', 'DATABASE_FILE is required.');
  openDatabase(file);
}

function run<T>(property: number | 'across', fn: (tx: Tx) => T): T {
  if (!db) openConfigured();
  if (scope !== undefined) throw new Error('Nested transactions are refused.');
  const connection = db!;
  return connection.transaction(() => {
    scope = property;
    let active = true;
    const tx: Tx = {
      now: new Date().toISOString(),
      query<T>(sql: string, params: SqlValue[] = []): T[] {
        if (!active || !connection.inTransaction) throw new Error('The transaction has ended.');
        try { return execute<T>(connection, sql, params); }
        catch (error) { active = false; throw error; }
      },
    };
    try {
      const result = fn(tx);
      // As in Postgres, a failed statement ends the transaction even when the caller catches it.
      if (!active) throw new Error('A statement failed, so nothing was saved.');
      return result;
    } finally { active = false; scope = undefined; }
  }).immediate();
}

function execute<T>(connection: Database.Database, sql: string, params: unknown[]): T[] {
  // Only the target of a write may name main. Anywhere else it would skip the property views.
  if (scope !== 'across' && /\bmain\b/i.test(sql.replace(/\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+main\./gi, ''))) {
    throw new Error('Read by plain table name, without main. Pass text as a parameter.');
  }
  const stmt = connection.prepare(sql);
  const bindings = Object.fromEntries(params.map((value, index) => {
    if (value === undefined || (typeof value === 'object' && value !== null && !Buffer.isBuffer(value))) throw new TypeError('Unsupported SQL parameter.');
    return [index + 1, typeof value === 'boolean' ? Number(value) : value];
  }));
  if (!stmt.reader) { stmt.run(bindings); return []; }
  // Keyed by result name, so the last of two same-named columns wins, like its value.
  const decode = new Map(stmt.columns().map(column => [column.name, decoders[`${column.table}.${column.column}`]]));
  const rows = stmt.all(bindings) as Record<string, unknown>[];
  for (const row of rows) for (const [name, convert] of decode) {
    if (convert && row[name] !== null) row[name] = convert(row[name]);
  }
  return camelRows<T>(rows);
}
