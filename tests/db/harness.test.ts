import { afterAll, beforeAll, expect, test } from 'vitest';
import { startDatabase } from './harness';

let database: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { database = await startDatabase(); }, 120000);
afterAll(async () => { await database.stop(); }, 30000);

test('a connection error before shutdown is raised, and one during shutdown is not', async () => {
  const closed = new Error('terminating connection due to administrator command');
  expect(() => database.pool.emit('error', closed)).toThrow(closed);
  const stopped = database.stop();
  expect(() => database.pool.emit('error', closed)).not.toThrow();
  await stopped;
  database = await startDatabase();
});
