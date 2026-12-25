import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { startDatabase } from "./harness";

test("hourly maximum preserves each property's old maximum", async () => {
  const db = await startDatabase("0042_hourly_max_hours.sql");
  try {
    await db.ownerPool.query("UPDATE settings SET hourly_durations=ARRAY[2,9,4] WHERE property_id=1");
    const before = (await db.ownerPool.query("SELECT property_id,(SELECT max(h) FROM unnest(hourly_durations) h) AS maximum FROM settings ORDER BY property_id")).rows;
    await db.ownerPool.query(await readFile("supabase/migrations/0042_hourly_max_hours.sql", "utf8"));
    expect((await db.ownerPool.query("SELECT property_id,hourly_max_hours AS maximum FROM settings ORDER BY property_id")).rows).toEqual(before);
    await expect(db.ownerPool.query("UPDATE settings SET hourly_max_hours=25")).rejects.toMatchObject({code:"23514"});
  } finally { await db.stop(); }
});
