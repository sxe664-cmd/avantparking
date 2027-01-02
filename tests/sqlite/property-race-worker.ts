import { parentPort, workerData } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { closeDatabase, openDatabase, transaction } from '../../lib/sqlite';
import { saveStripeAccount } from '../../lib/server/property-records';
import { reserveGuestPermit } from '../../lib/server/booking';
import { AppError } from '../../lib/server/errors';
const { file, signal, index, first } = workerData as { file: string; signal: SharedArrayBuffer; index: number; first: number };
const gate = new Int32Array(signal);
openDatabase(file); setProperty(1);
try {
  Atomics.add(gate, 0, 1); Atomics.notify(gate, 0);
  for (let n = Atomics.load(gate, 0); n < 2; n = Atomics.load(gate, 0))if (Atomics.wait(gate, 0, n, 10000) === 'timed-out') throw new Error('Start gate timed out');
  if (index !== first && Atomics.load(gate, 1) === 0 && Atomics.wait(gate, 1, 0, 10000) === 'timed-out') throw new Error('Commit gate timed out');
  if (index !== first) { Atomics.store(gate, 2, 1); Atomics.notify(gate, 2); }
  let result: string;
  try {
    result = transaction(tx => {
      if (index === first) { Atomics.store(gate, 1, 1); Atomics.notify(gate, 1); if (Atomics.load(gate, 2) === 0 && Atomics.wait(gate, 2, 0, 10000) === 'timed-out') throw new Error('Contending writer did not start'); }
      if (index === 0) { saveStripeAccount(tx, { ciphertext: 'new', livemode: false, stripeAccountId: 'acct_new', checkedAt: tx.now, chargesEnabled: true, disabledReason: null, staffId: 'user_staff' }); return 'saved'; }
      reserveGuestPermit(tx, { plate: 'RACE1', make: 'Ford', email: 'a@example.com', mode: 'hourly', quantity: 60, unitRateCents: 300, amountCents: 300, startsAt: tx.now, endsAt: new Date(Date.parse(tx.now) + 3600000).toISOString(), holdUntil: new Date(Date.parse(tx.now) + 300000).toISOString(), termsVersion: '2026-12-21' }); return 'ordered';
    });
  } catch (error) { if (!(error instanceof AppError)) throw error; result = error.code; }

  parentPort!.postMessage(result);
} finally { closeDatabase(); }
