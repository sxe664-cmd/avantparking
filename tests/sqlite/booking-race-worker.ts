import { parentPort, workerData } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { reserveGuestPermit, settleOrder } from '../../lib/server/booking';
import { AppError } from '../../lib/server/errors';
import { closeDatabase, openDatabase, transaction, type Tx } from '../../lib/sqlite';

const { file, signal, kind, count, index, orderId } = workerData as {
  file: string; signal: SharedArrayBuffer; kind: string; count: number; index: number; orderId?: string;
};
const gate = new Int32Array(signal);
const staged = kind === 'duplicate' || kind === 'last-space';

openDatabase(file);
setProperty(1);

function run(tx: Tx, attempt: number) {
  if (orderId && (kind === 'settlement' || index === 0)) {
    return settleOrder(tx, { orderId, sessionId: `cs_${orderId}`, paymentIntentId: `pi_${orderId}`, amountCents: 300 });
  }
  const plate = kind === 'duplicate' ? 'ABC1' : kind === 'last-space' ? (index === 0 ? 'FIRST' : 'SECOND') : `CAR${index * 5 + attempt}`;
  reserveGuestPermit(tx, {
    plate, make: 'Ford', email: kind === 'duplicate' ? 'guest@example.com' : `${plate}@example.com`,
    mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300,
    startsAt: tx.now, endsAt: new Date(Date.parse(tx.now) + 3_600_000).toISOString(),
    holdUntil: new Date(Date.parse(tx.now) + 2_160_000).toISOString(), termsVersion: '2026-12-21',
  });
  return 'reserved';
}

try {
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  for (let ready = Atomics.load(gate, 0); ready < count; ready = Atomics.load(gate, 0)) {
    if (Atomics.wait(gate, 0, ready, 10_000) === 'timed-out') throw new Error('Workers did not reach the start gate');
  }
  if (staged && index === 1 && Atomics.wait(gate, 1, 0, 10_000) === 'timed-out') {
    throw new Error('First writer did not signal');
  }
  const attempts = kind === 'capacity' ? 5 : kind === 'settlement' ? 2 : 1;
  const results = Array.from({ length: attempts }, (_, attempt) => {
    try {
      return transaction(tx => {
        const result = run(tx, attempt);
        if (staged && index === 0) {
          Atomics.store(gate, 1, 1);
          Atomics.notify(gate, 1);
          Atomics.wait(gate, 1, 1, 300);
        }
        return result;
      });
    } catch (error) {
      if (error instanceof AppError) return error.code;
      throw error;
    }
  });
  parentPort!.postMessage(results);
} finally {
  closeDatabase();
}
