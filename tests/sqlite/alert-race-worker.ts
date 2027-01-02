import { parentPort, workerData } from 'node:worker_threads';
import { claimAlertSlot } from '../../lib/server/alert-records';
import { closeDatabase, openDatabase, transactionAcrossProperties } from '../../lib/sqlite';

const { file, signal, now } = workerData as { file: string; signal: SharedArrayBuffer; now: string };
const gate = new Int32Array(signal);
openDatabase(file);
try {
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  for (let ready = Atomics.load(gate, 0); ready < 2; ready = Atomics.load(gate, 0)) {
    if (Atomics.wait(gate, 0, ready, 10_000) === 'timed-out') throw new Error('Workers did not reach the start gate');
  }
  parentPort!.postMessage(transactionAcrossProperties(tx => claimAlertSlot({ ...tx, now }, 1, 'refund_failed', 'key', false)));
} finally {
  closeDatabase();
}
