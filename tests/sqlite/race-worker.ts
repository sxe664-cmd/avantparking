import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase, closeDatabase, transaction } from '../../lib/sqlite';
import { useTestProperty as setProperty } from '../../lib/db';
const { file, signal, role } = workerData;
const gate = new Int32Array(signal);
openDatabase(file);
setProperty(1);
if (role === 'B') { Atomics.store(gate,1,1); Atomics.notify(gate,1); while (Atomics.load(gate,0) === 0) Atomics.wait(gate,0,0); }
else { while (Atomics.load(gate,1) === 0) Atomics.wait(gate,1,0); }
try {
const result = transaction(tx => {
  const [{ n }] = tx.query<{ n: number }>('SELECT count(*) AS n FROM permits');
  const [{ capacity }] = tx.query<{ capacity: number }>('SELECT capacity FROM settings');
  if (role === 'A') { Atomics.store(gate,0,1); Atomics.notify(gate,0); Atomics.wait(gate,0,1,300); }
  if (n >= capacity) return 'full';
  tx.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id)
    VALUES ($1,$1,$1,'Test','race@example.com','hourly','active','manual',$2,$3,$2,1)`, [role,tx.now,new Date(Date.parse(tx.now)+1200000).toISOString()]);
  return 'added';
});
parentPort!.postMessage(result);
} finally { closeDatabase(); }
