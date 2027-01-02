import { parentPort, workerData } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { openDatabase, closeDatabase, transaction } from '../../lib/sqlite';
import { reserveGuestPermit } from '../../lib/server/booking';
import { createStaffPermit, extendStaffPermit, claimPayLink } from '../../lib/server/staff-records';
import { AppError } from '../../lib/server/errors';
const { file, signal, kind, index, permitId, expectedEndsAt } = workerData as {
  file: string;
  signal: SharedArrayBuffer;
  kind: string;
  index: number;
  permitId: string;
  expectedEndsAt: string;
};
openDatabase(file);
setProperty(1);
const gate = new Int32Array(signal);
try {
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  while (Atomics.load(gate, 0) < 2) {
    if (Atomics.wait(gate, 0, 1, 10000) === 'timed-out')
      throw new Error('Start gate timed out');
  }
  if (kind === 'extension' && index === 1)
    while (Atomics.load(gate, 1) === 0) {
      if (Atomics.wait(gate, 1, 0, 10000) === 'timed-out')
        throw new Error('Writer gate timed out');
    }
  if (kind === 'extension' && index === 1) {
    Atomics.store(gate, 1, 2);
    Atomics.notify(gate, 1);
  }
  try {
    transaction(tx => {
      if (kind === 'pay-link')
        return claimPayLink(tx, 'user_race');
      if (kind === 'extension') {
        extendStaffPermit(tx, { permitId, expectedEndsAt, newEndsAt: new Date(Date.parse(expectedEndsAt) + (index + 1) * 3600000).toISOString(), amountCents: 500, staffId: 'user_race', note: 'Race' });
        if (index === 0) {
          Atomics.store(gate, 1, 1);
          Atomics.notify(gate, 1);
          while (Atomics.load(gate, 1) !== 2) {
            if (Atomics.wait(gate, 1, 1, 10000) === 'timed-out')
              throw new Error('Contending writer did not start');
          }
        }
        return;
      }
      const quote = { plate: `RACE${index}`, make: 'Ford', email: 'race@example.com', mode: 'hourly' as const, quantity: 60, unitRateCents: 300, amountCents: 300, startsAt: tx.now, endsAt: new Date(Date.parse(tx.now) + 3600000).toISOString() };
      if (index === 0)
        reserveGuestPermit(tx, { ...quote, termsVersion: '2026-12-21', holdUntil: new Date(Date.parse(tx.now) + 1800000).toISOString() });
      else
        createStaffPermit(tx, { ...quote, source: 'manual', staffId: 'user_race' });
    });
    parentPort!.postMessage('ok');
  }
  catch (error) {
    if (error instanceof AppError)
      parentPort!.postMessage(error.code);
    else
      throw error;
  }
}
finally {
  closeDatabase();
}
