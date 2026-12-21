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
test("new settings default to 30 minutes and no directions", async () => {
  expect(await withProperty(1, getSettings)).toMatchObject({payWithinMinutes:30,lotDirections:""});
});
test("saves each property's payment window and directions with its audit event", async () => {
  const other = await withProperty(101, getSettings);
  await withProperty(1, async () => {
    const settings = await getSettings();
    for (const minutes of [5,240]) {
      await updateSettings({...settings,payWithinMinutes:minutes,lotDirections:"Take the north entrance."}, "staff-window");
      expect(await getSettings()).toMatchObject({payWithinMinutes:minutes,lotDirections:"Take the north entrance."});
    }
    await updateSettings({...settings,payWithinMinutes:60,lotDirections:""}, "staff-window");
    expect(await getSettings()).toMatchObject({payWithinMinutes:60,lotDirections:""});
  });
  expect(await withProperty(101,getSettings)).toEqual(other);
  const audit=await database.pool.query("SELECT * FROM audit_events WHERE actor='staff-window' AND action='settings_saved'");
  expect(audit.rows).toHaveLength(3);
});
test.each([4,241,5.5])("refuses invalid minutes %s before saving", async payWithinMinutes => {
  await withProperty(1,async()=>{
    const settings=await getSettings();
    await expect(updateSettings({...settings,payWithinMinutes},"staff")).rejects.toMatchObject({code:"invalid_settings"});
    expect(await getSettings()).toEqual(settings);
  });
});
test("accepts 500 characters and refuses longer directions",async()=>{
  await withProperty(1,async()=>{
    const settings=await getSettings();
    await updateSettings({...settings,lotDirections:"a".repeat(500)},"staff");
    expect((await getSettings()).lotDirections).toHaveLength(500);
    await expect(updateSettings({...settings,lotDirections:"a".repeat(501)},"staff")).rejects.toMatchObject({code:"invalid_settings"});
  });
});
test.each([4,241])("database refuses invalid pay window %s",async minutes=>{
  await expect(database.pool.query("UPDATE settings SET pay_within_minutes=$1",[minutes])).rejects.toMatchObject({code:"23514"});
});
test("database refuses directions longer than 500 characters",async()=>{
  await expect(database.pool.query("UPDATE settings SET lot_directions=$1",["x".repeat(501)])).rejects.toMatchObject({code:"23514"});
});
