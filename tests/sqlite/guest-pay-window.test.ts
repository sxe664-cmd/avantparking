import { afterEach, beforeEach, expect, test } from "vitest";
import { startDatabase } from "./harness";
import { openSql } from "./sql";
import { withProperty } from "../../lib/db";
import { getSettings, updateSettings } from "../../lib/server/settings";
let database: ReturnType<typeof startDatabase>;
beforeEach(() => { database = startDatabase(); });
afterEach(() => database.stop());
test("settings save ignores retired fields and records its audit event", async () => {
  await withProperty(1, async () => {
    const settings = await getSettings();
    const input = { ...settings, lotDirections: "Retired", replyTo: "invalid" };
    await updateSettings(input, "staff-window");
    expect(await getSettings()).toEqual(settings);
  });
  const sql = openSql(database.file);
  const saved = sql.query("SELECT * FROM audit_events WHERE actor='staff-window' AND action='settings_saved'").rows;
  sql.close();
  expect(saved).toHaveLength(1);
});
