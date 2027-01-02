import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { useTestProperty } from '../../lib/db';
import { closeDatabase, openDatabase, transaction, transactionAcrossProperties, type Tx, type SqlValue } from '../../lib/sqlite';
import { startDatabase } from './harness';

const attempt = (sql: string, params?: unknown[]) => () => transaction(tx => tx.query(sql, params as SqlValue[]));
let db: ReturnType<typeof startDatabase>;
beforeEach(() => { db = startDatabase(); useTestProperty(1); });
afterEach(() => { useTestProperty(undefined); db?.stop(); });

test('connection settings preserve money-safe defaults', () => {
  transaction(tx => {
    for (const [name, value] of Object.entries({ journal_mode: 'wal', foreign_keys: 1, recursive_triggers: 1, busy_timeout: 5000, synchronous: 2 })) {
      expect(Object.values(tx.query<Record<string, unknown>>(`SELECT * FROM pragma_${name}`)[0])[0]).toBe(value);
    }
  });
});
test('a property sees, changes and counts only its own rows', () => {
  transaction(tx => {
    expect(tx.query('SELECT id FROM permits')).toEqual([]);
    expect(tx.query('SELECT id FROM orders')).toEqual([]);
    expect(tx.query('SELECT id FROM properties')).toEqual([{ id: 1 }]);
    expect(tx.query('SELECT property_id,capacity FROM settings')).toEqual([{ propertyId: 1, capacity: 20 }]);
    expect(tx.query('UPDATE main.settings SET capacity=19 WHERE property_id=1 RETURNING capacity')).toEqual([{ capacity: 19 }]);
  });
  expect(attempt("UPDATE main.permits SET plate='STOLEN'")).toThrow(/Property write refused/);
  expect(transactionAcrossProperties(tx => tx.query("SELECT count(*) AS n FROM main.permits WHERE plate='ABC123'"))).toEqual([{ n: 3 }]);
  expect(() => transactionAcrossProperties(tx => tx.query('SELECT * FROM permits'))).toThrow();
  useTestProperty(undefined);
  expect(() => transaction(() => 1)).toThrow('No property is set for this request.');
});
test('a property cannot link to another property rows', () => {
  const now = new Date().toISOString();
  for (const sql of [
    `INSERT INTO main.audit_events(id,property_id,permit_id,actor,action,created_at) VALUES ('a',1,'permit-101','system','probe',$1)`,
    `INSERT INTO main.notifications(id,property_id,permit_id,kind,dedupe_key,next_attempt_at,created_at) VALUES ('n',1,'permit-101','confirmation','probe',$1,$1)`,
    `INSERT INTO main.orders(id,property_id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,created_at) VALUES ('o',1,'permit-101','initial','offline',1,'hourly',0,0,$1,'paid',$1)`,
    `INSERT INTO main.refunds(id,property_id,order_id,amount_cents,reason,status,created_at) VALUES ('r',1,'order-101',1,'probe','pending',$1)`,
  ]) expect(attempt(sql, [now]), sql).toThrow(/FOREIGN KEY/);
});
test('main reads are refused in any form; legal writes and aliases work', () => {
  for (const schema of ['main.', 'MAIN .', '"main" .', '[main] .', '`main` .', "'main'.", 'main\n.', 'main/* x */.', 'main-- x\n.']) {
    expect(attempt(`SELECT * FROM ${schema}permits`), schema).toThrow(/without main/);
    expect(attempt(`INSERT INTO main.permits SELECT * FROM permits WHERE (SELECT count(*) FROM ${schema}permits)<5`), schema).toThrow(/without main/);
    expect(attempt(`UPDATE main.settings SET capacity=(SELECT count(*) FROM ${schema}permits) WHERE property_id=1`), schema).toThrow(/without main/);
  }
  expect(attempt('UPDATE main.settings SET capacity=capacity WHERE property_id=1')()).toEqual([]);
  expect(attempt('UPDATE main.orders AS o SET amount_cents=0 WHERE o.id=$1', ['absent'])()).toEqual([]);
  expect(attempt('UPDATE settings SET capacity=2')).toThrow();
});
test('property metadata grants allow only timezone and setup completion', () => {
  const now = new Date().toISOString();
  for (const set of ["name='Changed'", "slug='changed'", "logo=x'00',logo_type='image/png'"]) expect(attempt(`UPDATE main.properties SET ${set} WHERE id=1`), set).toThrow(/Property write refused/);
  attempt("UPDATE main.properties SET timezone='UTC',setup_completed_at=$1 WHERE id=1", [now])();
  expect(attempt('DELETE FROM main.properties WHERE id=1')).toThrow(/Property write refused/);
  expect(attempt("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (9,'nine','Nine','UTC',$1)", [now])).toThrow(/Property write refused/);
});
test('decodes origin columns through views, joins, and RETURNING; parameters stay strict', () => {
  transaction(tx => {
    const [row] = tx.query<Record<string, unknown>>('SELECT s.* FROM settings s JOIN properties p ON p.id=s.property_id');
    expect(row.overnightDurations).toEqual([1,2,3,4,5,7]);
    const schema = readFileSync('drizzle/0000_init.sql', 'utf8');
    const bools = [...schema.matchAll(/CONSTRAINT (\w+)_bool CHECK \((\w+) IN/g)];
    expect(bools).toHaveLength(6);
    for (const [, constraint, column] of bools) {
      const table = constraint.startsWith('settings_') ? 'settings' : 'stripe_accounts';
      if (table === 'stripe_accounts') continue;
      expect(row[column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())]).toBe(true);
    }
    expect(tx.query('UPDATE main.settings SET hourly_enabled=$1 WHERE property_id=1 RETURNING hourly_enabled,overnight_durations', [false])).toEqual([{ hourlyEnabled: false, overnightDurations: [1,2,3,4,5,7] }]);
    expect(tx.query(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,charges_enabled,updated_at) VALUES (1,'x',$1,$2,$3) RETURNING livemode,charges_enabled,details_reason`, [true,false,tx.now])).toEqual([{ livemode: true, chargesEnabled: false, detailsReason: null }]);
    expect(tx.query(`INSERT INTO main.audit_events(id,property_id,actor,action,details,created_at) VALUES ('a',1,'system','settings_saved',$1,$2) RETURNING details`, ['{"ok":true}',tx.now])).toEqual([{ details: { ok: true } }]);
    expect(tx.query('SELECT details FROM audit_events')).toEqual([{ details: { ok: true } }]);
    expect(tx.query('SELECT $1 AS a,$1 AS b',[true])).toEqual([{ a: 1,b: 1 }]);
    // Two columns with one name: the last one wins, as in pg, and is converted as itself.
    expect(tx.query('SELECT overnight_durations,overnight_durations FROM settings')).toEqual([{ overnightDurations: [1,2,3,4,5,7] }]);
    expect(tx.query('SELECT hourly_enabled,2 AS hourly_enabled FROM settings')).toEqual([{ hourlyEnabled: 2 }]);
  });
  for (const value of [new Date(), undefined, {}]) expect(attempt('SELECT $1', [value])).toThrow();
});
test('rollback, nested, async and expired transactions are refused', () => {
  let ended: Tx | undefined;
  expect(() => transaction(tx => { tx.query('UPDATE main.settings SET capacity=0 WHERE property_id=1'); throw new Error('rollback'); })).toThrow('rollback');
  expect(transaction(tx => tx.query('SELECT capacity FROM settings'))).toEqual([{ capacity: 20 }]);
  transaction(tx => { ended = tx; expect(() => transaction(() => 1)).toThrow(); expect(() => transactionAcrossProperties(() => 1)).toThrow(); });
  expect(() => ended!.query('SELECT 1')).toThrow();
  // A handle kept from one request must not run inside another property's transaction.
  useTestProperty(101);
  transaction(() => { expect(() => ended!.query('SELECT 1')).toThrow(/has ended/); });
  useTestProperty(1);
  expect(() => {
    // @ts-expect-error asynchronous transaction callbacks must not compile
    transaction(async tx => { tx.query('UPDATE main.settings SET capacity=0 WHERE property_id=1'); });
  }).toThrow();
  expect(transaction(tx => tx.query('SELECT capacity FROM settings'))).toEqual([{ capacity: 20 }]);
});
test('a failed statement saves nothing, even when the caller catches it', () => {
  expect(() => transaction(tx => {
    tx.query('UPDATE main.settings SET capacity=5 WHERE property_id=1');
    try { tx.query('UPDATE main.settings SET capacity=-1 WHERE property_id=1'); } catch { /* the mistake under test */ }
    return 'looks fine';
  })).toThrow(/saved/);
  for (const end of ['COMMIT', 'ROLLBACK']) expect(() => transaction(tx => { tx.query(end); tx.query('UPDATE main.settings SET capacity=6 WHERE property_id=1'); }), end).toThrow();
  expect(transaction(tx => tx.query('SELECT capacity FROM settings'))).toEqual([{ capacity: 20 }]);
});
test('reopening keeps data and applies migrations once', () => {
  const before = transactionAcrossProperties(tx => tx.query('SELECT * FROM main.__drizzle_migrations'));
  closeDatabase(); openDatabase(db.file);
  expect(transactionAcrossProperties(tx => tx.query('SELECT * FROM main.__drizzle_migrations'))).toEqual(before);
  expect(transaction(tx => tx.query('SELECT capacity FROM settings'))).toEqual([{ capacity: 20 }]);
});
test('last spot race serializes read then write on two real connections', async () => {
  transaction(tx => tx.query('UPDATE main.settings SET capacity=1 WHERE property_id=1'));
  const signal = new SharedArrayBuffer(8);
  const workers = ['A','B'].map(role => new Worker(new URL('./race-worker.ts', import.meta.url), {
    workerData: { file: db.file, signal, role },
    execArgv: ['--require','./scripts/local-runtime.cjs','--conditions=react-server','--import','tsx'],
  }));
  const settled = await Promise.allSettled(workers.map(worker => new Promise<string>((resolve,reject) => {
    let result: string;
    let failure: unknown;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => failure ? reject(failure) : code ? reject(new Error(`worker exit ${code}`)) : resolve(result));
  })));
  const results = settled.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
  expect(results).toEqual(['added','full']);
  expect(transaction(tx => tx.query('SELECT count(*) AS n FROM permits'))).toEqual([{ n: 1 }]);
});

test('every main table rejects foreign inserts, updates, moves, deletes, replacements and upserts', () => {
  transactionAcrossProperties(tx => {
    for (const id of [1,101]) {
      if (id === 1) {
        tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id) VALUES ('permit-1','permit-1','OWN','Test','own@example.com','hourly','active','manual',$1,$2,$1,1)`,[tx.now,new Date(Date.parse(tx.now)+1200000).toISOString()]);
        tx.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at,created_at,property_id) VALUES ('order-1','permit-1','initial','offline',1,'hourly',300,300,$1,'paid',$1,$1,1)`,[tx.now]);
        tx.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id) VALUES ('notification-1','permit-1','expiring','own',$1,$1,1)`,[tx.now]);
      }
      tx.query(`INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,'staff@example.com',$2)`,[`staff-${id}`,id]);
      tx.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,created_at,property_id) VALUES ($1,$2,1,'pending','probe',$3,$4)`,[`refund-${id}`,`order-${id}`,tx.now,id]);
      tx.query(`INSERT INTO main.audit_events(id,actor,action,created_at,property_id) VALUES ($1,'system','settings_saved',$2,$3)`,[`audit-${id}`,tx.now,id]);
      tx.query(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,updated_at) VALUES ($1,'x',0,$2)`,[id,tx.now]);
      tx.query(`INSERT INTO main.incident_alert_limits(kind,fingerprint,last_posted_at,property_id) VALUES ('probe','probe',$1,$2)`,[tx.now,id]);
    }
  });
  const tables = transactionAcrossProperties(tx => tx.query<{name:string}>("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'__drizzle_migrations'").map(({name}) => {
    const key = name === 'properties' ? 'id' : 'property_id';
    const columns = tx.query<{name:string}>(`SELECT name FROM pragma_table_info('${name}')`).map(c => c.name);
    const [row] = tx.query<Record<string,unknown>>(`SELECT * FROM main.${name} WHERE ${key}=101`);
    return {name,key,columns,values:columns.map(c => { const value = row[c.replace(/_([a-z])/g,(_,letter:string)=>letter.toUpperCase())]; return typeof value === 'object' && value !== null && !Buffer.isBuffer(value) ? JSON.stringify(value) : value; })};
  }));
  for (const {name,key,columns,values} of tables) {
    const insert = `INTO main.${name}(${columns.join(',')}) VALUES (${columns.map((_,i)=>`$${i+1}`).join(',')})`;
    for (const [sql,params] of [
      [`INSERT ${insert}`,values],
      [`UPDATE main.${name} SET ${key}=${key} WHERE ${key}=101`,[]],
      [`UPDATE main.${name} SET ${key}=101 WHERE ${key}=1`,[]],
      [`UPDATE main.${name} SET ${key}=1 WHERE ${key}=101`,[]],
      [`DELETE FROM main.${name} WHERE ${key}=101`,[]],
      [`INSERT OR REPLACE ${insert}`,values],
      [`INSERT ${insert} ON CONFLICT DO UPDATE SET ${key}=${key}`,values],
    ] as [string,unknown[]][]) expect(attempt(sql,params),sql).toThrow(/Property write refused/);
  }
});

test('REPLACE cannot delete another property through a conflicting unique key', () => {
  transactionAcrossProperties(tx => tx.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ('foreign-staff','foreign@example.com',101)"));
  expect(attempt("INSERT OR REPLACE INTO main.staff(user_id,email,property_id) VALUES ('foreign-staff','replacement@example.com',1)")).toThrow(/Property write refused/);
  expect(attempt("INSERT INTO main.staff(user_id,email,property_id) VALUES ('foreign-staff','replacement@example.com',1) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email")).toThrow(/Property write refused/);
  expect(transactionAcrossProperties(tx => tx.query("SELECT property_id,email FROM main.staff WHERE user_id='foreign-staff'"))).toEqual([{propertyId:101,email:'foreign@example.com'}]);
});

test('a missing DATABASE_FILE fails with a clear error', () => {
  closeDatabase();
  vi.stubEnv('DATABASE_FILE', '');
  expect(() => transaction(() => 1)).toThrow('DATABASE_FILE is required.');
  vi.unstubAllEnvs();
});
