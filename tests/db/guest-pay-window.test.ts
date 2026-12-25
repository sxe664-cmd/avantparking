import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { startDatabase } from "./harness";
import { withProperty } from "../../lib/db";
import { getSettings, updateSettings } from "../../lib/server/settings";
let database: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  database = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.pool.options.port}/postgres`);
});
afterAll(async () => { await database?.stop(); vi.unstubAllEnvs(); });
test("settings save ignores retired fields and records its audit event", async () => {
  await withProperty(1, async () => {
    const settings = await getSettings();
    const input = { ...settings, lotDirections: "Retired", replyTo: "invalid" };
    await updateSettings(input, "staff-window");
    expect(await getSettings()).toEqual(settings);
  });
  expect((await database.pool.query("SELECT * FROM audit_events WHERE actor='staff-window' AND action='settings_saved'")).rows).toHaveLength(1);
});
