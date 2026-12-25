import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { startDatabase } from "./harness";

test("existing settings lose directions and reply-to but retain their parking configuration", async () => {
  const migration = "0041_drop_lot_directions_reply_to.sql";
  const db = await startDatabase(migration);
  try {
    await db.ownerPool.query(`
      UPDATE public.settings SET lot_directions='Use the side entrance',
        reply_to='desk@example.test', capacity=37 WHERE property_id=1
    `);
    await db.ownerPool.query(await readFile(`supabase/migrations/${migration}`, "utf8"));

    const { rows: [settings] } = await db.ownerPool.query(
      "SELECT * FROM public.settings WHERE property_id=1",
    );
    expect(settings.capacity).toBe(37);
    expect(settings).not.toHaveProperty("lot_directions");
    expect(settings).not.toHaveProperty("reply_to");
  } finally {
    await db.stop();
  }
});
