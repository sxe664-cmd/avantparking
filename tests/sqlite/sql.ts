import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

/**
 * A test's own connection to the app's database file, for setting up rows and reading results.
 * Plain table names read property 1 only. Writes name main.<table>; at(seconds) is a time from now, uuid() a new ID.
 */
export function openSql(file: string) {
  const connection = new Database(file, { fileMustExist: true });
  connection.pragma('foreign_keys=ON');
  connection.function('at', (seconds: unknown) => new Date(Date.now() + Number(seconds) * 1000).toISOString());
  connection.function('uuid', () => randomUUID());
  const tables = connection.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'__drizzle_migrations'").all() as { name: string }[];
  for (const { name } of tables) {
    connection.exec(`CREATE TEMP VIEW "${name}" AS SELECT * FROM main."${name}" WHERE ${name === 'properties' ? 'id' : 'property_id'}=1`);
  }
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query<T = any>(sql: string, params: unknown[] = []): { rows: T[] } {
      const statement = connection.prepare(sql);
      const bindings = Object.fromEntries(params.map((value, index) => [index + 1, typeof value === 'boolean' ? Number(value) : value]));
      if (statement.reader) return { rows: statement.all(bindings) as T[] };
      statement.run(bindings);
      return { rows: [] };
    },
    close: () => connection.close(),
  };
}
