import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { startDatabase } from "./harness";

test("hourly maximum preserves each property's old maximum", async () => {
  const db = await startDatabase("0042_hourly_max_hours.sql");
  try {
    await db.ownerPool.query("UPDATE settings SET hourly_durations=ARRAY[2,9,4] WHERE property_id=1");
    await db.ownerPool.query("INSERT INTO properties(id,slug,name,timezone) VALUES (101,'empty-hours','Empty hours','UTC'); INSERT INTO settings SELECT (jsonb_populate_record(s, '{\"id\":101,\"property_id\":101}')).* FROM settings s WHERE property_id=1");
    await db.ownerPool.query("UPDATE settings SET hourly_enabled=false, hourly_durations=ARRAY[]::integer[] WHERE property_id=101");
    const before = (await db.ownerPool.query("SELECT property_id,coalesce((SELECT max(h) FROM unnest(hourly_durations) h),1) AS maximum FROM settings ORDER BY property_id")).rows;
    await db.ownerPool.query(await readFile("supabase/migrations/0042_hourly_max_hours.sql", "utf8"));
    expect((await db.ownerPool.query("SELECT property_id,hourly_max_hours AS maximum FROM settings ORDER BY property_id")).rows).toEqual(before);
    await expect(db.ownerPool.query("UPDATE settings SET hourly_max_hours=25")).rejects.toMatchObject({code:"23514"});
    await expect(db.ownerPool.query("UPDATE settings SET hourly_max_hours=0")).rejects.toMatchObject({code:"23514"});
    await db.ownerPool.query("UPDATE settings SET hourly_max_hours=24");
  } finally { await db.stop(); }
});
