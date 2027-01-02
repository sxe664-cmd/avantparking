import { parentPort, workerData } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { claimNotification, claimStripeCheckouts } from '../../lib/server/job-records';
import { closeDatabase, openDatabase, transaction } from '../../lib/sqlite';

const { file, signal, now } = workerData as { file: string; signal: SharedArrayBuffer; now: string };
const gate = new Int32Array(signal);
openDatabase(file);
setProperty(1);

try {
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  if (Atomics.wait(gate, 0, 1, 10_000) === 'timed-out') throw new Error('Workers did not reach the start gate');
  const result = transaction(tx => {
    tx.now = now;
    return { orders: claimStripeCheckouts(tx).map(order => order.id), notice: claimNotification(tx)?.id };
  });
  parentPort!.postMessage(result);
} finally {
  closeDatabase();
}
