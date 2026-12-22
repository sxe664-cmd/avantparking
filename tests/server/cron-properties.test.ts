import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { POST } from "../../app/api/cron/route";
import { flushIncidents } from "../../lib/server/incidents";
import { startDatabase } from "../db/harness";

vi.mock("next/server", () => ({ after: vi.fn() }));

let database: Awaited<ReturnType<typeof startDatabase>>;

beforeAll(async () => {
  database = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.pool.options.port}/postgres`);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "synthetic-permit-signing-key");
  vi.stubEnv("CRON_SECRET", "secret");
});

afterAll(async () => {
  await flushIncidents();
  await database?.stop();
  vi.unstubAllEnvs();
});

const run = () => POST(new Request("https://parking.example/api/cron", { method: "POST", headers: { authorization: "Bearer secret" } }));

test("a property whose jobs are stuck does not hold up the scheduled jobs of the others", async () => {
  // The harness seeds properties 101 to 103, each with a due notification that has never been tried.
  const pending = async () => (await database.ownerPool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM notifications WHERE property_id = 101 AND attempts = 0")).rows[0].n;
  expect(await pending()).toBe(1);

  // Hold property 1's settings row, which its notification job locks, so property 1 cannot finish.
  const blocker = await database.ownerPool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT 1 FROM settings WHERE property_id = 1 FOR UPDATE");
  const cron = run();
  try {
    // One at a time, property 101 would wait until property 1's queries time out.
    await expect.poll(pending, { timeout: 3_000 }).toBe(0);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await cron;
  }
});
