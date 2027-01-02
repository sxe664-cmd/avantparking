import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GET } from "../../app/api/health/route";
import { startFakeSlack } from "../e2e/local-stack";
import { POST } from "../../app/api/cron/route";
import { currentPropertyId } from "../../lib/db";
import * as notifications from "../../lib/server/notifications";
import * as alertRecords from "../../lib/server/alert-records";
import { definitions, flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

vi.mock("next/server", () => ({ after: vi.fn() }));

let database: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "synthetic-permit-signing-key");
  vi.stubEnv("CRON_SECRET", "secret");
});

afterAll(async () => {
  await flushIncidents();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  database = startDatabase();
  sql = openSql(database.file);
});

afterEach(async () => {
  await flushIncidents();
  sql.close();
  database.stop();
});

const run = () => POST(new Request("https://parking.example/api/cron", { method: "POST", headers: { authorization: "Bearer secret" } }));

test("a property whose jobs are stuck does not hold up the scheduled jobs of the others", async () => {
  // The harness seeds properties 101 to 103, each with a due notification that has never been tried.
  const pending = () => sql.query<{ n: number }>(
    "SELECT count(*) AS n FROM main.notifications WHERE property_id = 101 AND attempts = 0").rows[0].n;
  expect(pending()).toBe(1);

  // Property 1's job waits on a call that does not answer, so property 1 cannot finish.
  let release!: () => void;
  const stuck = new Promise<void>(resolve => { release = resolve; });
  const job = notifications.runNotificationJob;
  const spy = vi.spyOn(notifications, "runNotificationJob").mockImplementation(async (...args) => {
    if (currentPropertyId() === 1) await stuck;
    return job(...args);
  });
  let finished = false;
  const cron = run().finally(() => { finished = true; });
  try {
    // One at a time, property 101 would wait for property 1.
    await expect.poll(pending, { timeout: 3_000 }).toBe(0);
    expect(finished).toBe(false);
  } finally {
    release();
    await cron;
    spy.mockRestore();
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
    expect(sql.query("SELECT count(*) AS n FROM main.properties WHERE cron_finished_at IS NULL").rows[0].n).toBe(0);
    sql.query("INSERT INTO main.properties(id,slug,name,timezone,created_at) VALUES (104,'new-hotel','New Hotel','America/Chicago',at(0))");
    await probe();
    expect(missed()).toHaveLength(0);
  });

  test("a minute job stopped for over three minutes triggers one alert for all properties", async () => {
    sql.query("UPDATE main.properties SET cron_finished_at=at(-240)");
    await probe();
    clock += 60_000;
    await probe();
    expect(missed()).toHaveLength(1);
    expect(missed()[0].text).toContain("All properties");
  });

  test("health queries the database only once within sixty seconds", async () => {
    sql.query("UPDATE main.properties SET cron_finished_at=at(0)");
    const queries = vi.spyOn(alertRecords, "heartbeatStale");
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
    sql.query("UPDATE main.properties SET cron_finished_at=NULL");
    await probe();
    expect(missed()).toHaveLength(0);
    uptime.mockReturnValue(301);
    clock += 60_000;
    await probe();
    expect(missed()).toHaveLength(1);
  });
});
