import { parentPort, workerData } from 'node:worker_threads';
import { useTestProperty as setProperty } from '../../lib/db';
import { AppError } from '../../lib/server/errors';
import { claimPendingRefunds, finishRefund, recordExternalRefund, requestRefund } from '../../lib/server/refund-records';
import { closeDatabase, openDatabase, transaction } from '../../lib/sqlite';

const { file, signal, kind, id, amountCents, now } = workerData as {
  file: string; signal: SharedArrayBuffer; kind: 'request' | 'finish' | 'claim' | 'external'; id: string; amountCents: number; now: string;
};
const gate = new Int32Array(signal);
openDatabase(file);
setProperty(1);
try {
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  if (Atomics.wait(gate, 0, 1, 10_000) === 'timed-out') throw new Error('Other worker did not reach the start gate');
  const result = transaction(tx => {
    switch (kind) {
      case 'request': return [requestRefund(tx, { orderId: id, amountCents, reason: 'requested', staffId: null })];
      case 'finish': {
        const changed = finishRefund(tx, { refundId: id, status: 'succeeded', stripeRefundId: 're_race' });
        return changed ? [changed.id] : [];
      }
      case 'external': {
        const changed = recordExternalRefund(tx, {
          paymentIntentId: `pi_${id}`, stripeRefundId: 're_dashboard_race', amountCents, status: 'succeeded', createdAt: now,
        });
        return changed ? [changed.id] : [];
      }
      case 'claim': return claimPendingRefunds(tx).map(row => row.id);
    }
  });
  parentPort!.postMessage(result);
} catch (error) {
  if (!(error instanceof AppError)) throw error;
  parentPort!.postMessage([error.code]);
} finally {
  closeDatabase();
}
