import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { startDatabase } from "./harness";

test("shared sender migration preserves accounts and backfills property reply-to addresses", async () => {
  const db = await startDatabase("0038_shared_sender.sql");
  try {
    await db.pool.query(`
      INSERT INTO properties(id,slug,name,timezone) VALUES (101,'other-hotel','Other Hotel','UTC');
      INSERT INTO settings SELECT (jsonb_populate_record(s, '{"id":101,"property_id":101}')).*
        FROM settings s WHERE property_id=1;
      INSERT INTO mail_account(id,property_id,login,address,sender_name,reply_to,password_ciphertext,updated_by)
      VALUES (1,1,'first-login','first@example.com','First Parking','desk@example.com','saved-first','00000000-0000-0000-0000-000000000001'),
        (101,101,'second-login','second@example.com','Second Parking',NULL,'saved-second','00000000-0000-0000-0000-000000000001');
    `);
    const before = await db.pool.query("SELECT * FROM mail_account ORDER BY property_id");
    await db.pool.query(await readFile("supabase/migrations/0038_shared_sender.sql", "utf8"));
    expect((await db.pool.query("SELECT * FROM mail_account ORDER BY property_id")).rows).toEqual(before.rows);
    expect((await db.pool.query("SELECT property_id,reply_to FROM settings ORDER BY property_id")).rows).toEqual([
      { property_id: 1, reply_to: "desk@example.com" }, { property_id: 101, reply_to: "second@example.com" },
    ]);
    expect((await db.pool.query(`SELECT
      has_column_privilege('parking_app','settings','reply_to','SELECT') AS readable,
      has_column_privilege('parking_app','settings','reply_to','UPDATE') AS writable`)).rows).toEqual([
      { readable: true, writable: true },
    ]);
  } finally { await db.stop(); }
});
