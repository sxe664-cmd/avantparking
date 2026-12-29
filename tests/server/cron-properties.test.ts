import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GET } from "../../app/api/health/route";
import { startFakeSlack } from "../e2e/local-stack";
import { POST } from "../../app/api/cron/route";
import * as db from "../../lib/db";
import { definitions, flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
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

describe("minute job monitoring", () => {
  let slack: Awaited<ReturnType<typeof startFakeSlack>>;
  let clock = 1_000_000;

  beforeAll(async () => {
    slack = await startFakeSlack();
    vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  });

  beforeEach(async () => {
    await flushIncidents();
    resetIncidentLimits();
    slack.messages.length = 0;
    clock += 60_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(process, "uptime").mockReturnValue(301);
  });

  afterEach(async () => {
    await flushIncidents();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", undefined);
    await slack.stop();
  });

  const missed = () => slack.messages.filter(message => message.text.includes(definitions.scheduled_job_missed.title));
  const probe = async () => {
    expect(GET().status).toBe(200);
    await flushIncidents();
  };

  test("a property added since the last minute job does not trigger a missed alert", async () => {
    await run();
    expect((await database.ownerPool.query("SELECT count(*)::int AS n FROM properties WHERE cron_finished_at IS NULL")).rows[0].n).toBe(0);
    await database.ownerPool.query("INSERT INTO properties(id,slug,name,timezone) VALUES (104,'new-hotel','New Hotel','America/Chicago')");
    await probe();
    expect(missed()).toHaveLength(0);
  });

  test("a minute job stopped for over three minutes triggers one alert for all properties", async () => {
    await database.ownerPool.query("UPDATE properties SET cron_finished_at=now()-interval '4 minutes'");
    await probe();
    clock += 60_000;
    await probe();
    expect(missed()).toHaveLength(1);
    expect(missed()[0].text).toContain("All properties");
  });

  test("health queries the database only once within sixty seconds", async () => {
    await database.ownerPool.query("UPDATE properties SET cron_finished_at=now()");
    const queries = vi.spyOn(db, "unscopedQuery");
    await probe();
    clock += 59_999;
    await probe();
    expect(queries).toHaveBeenCalledTimes(1);
    clock += 1;
    await probe();
    expect(queries).toHaveBeenCalledTimes(2);
  });

  test("a job that has never finished gets five minutes after process start", async () => {
    const uptime = vi.mocked(process.uptime);
    uptime.mockReturnValue(240);
    await database.ownerPool.query("UPDATE properties SET cron_finished_at=NULL");
    await probe();
    expect(missed()).toHaveLength(0);
    uptime.mockReturnValue(301);
    clock += 60_000;
    await probe();
    expect(missed()).toHaveLength(1);
  });
});
