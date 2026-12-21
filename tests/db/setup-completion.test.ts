import { expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { runMigration } from "../../scripts/setup-supabase";
import { startDatabase } from "./harness";
test("existing lots are completed by migration while a new property remains unfinished", async () => {
  const db = await startDatabase("0034_setup_completion.sql");
  try {
    await db.ownerPool.query("INSERT INTO properties(slug,name,timezone) VALUES('unfinished','Unfinished','UTC')");
    const client = await db.ownerPool.connect();
    try { await runMigration(client, await readFile("supabase/migrations/0034_setup_completion.sql", "utf8")); }
    finally { client.release(); }
    expect((await db.ownerPool.query("SELECT setup_completed_at IS NOT NULL AS completed FROM properties WHERE id=1")).rows).toEqual([{ completed: true }]);
    expect((await db.ownerPool.query("SELECT setup_completed_at FROM properties WHERE slug='unfinished'")).rows).toEqual([{ setup_completed_at: null }]);
  } finally { await db.stop(); }
});
test("the app role can finish setup for its own property only", async () => {
  const db = await startDatabase();
  const client = await db.ownerPool.connect();
  try {
    await client.query("UPDATE properties SET setup_completed_at=NULL");
    await client.query("BEGIN; SET LOCAL ROLE parking_app; SELECT set_config('app.property_id','101',true)");
    const finished = await client.query("UPDATE properties SET setup_completed_at=now() WHERE setup_completed_at IS NULL RETURNING id");
    await client.query("COMMIT");
    expect(finished.rows).toEqual([{ id: 101 }]);
    expect((await client.query("SELECT id FROM properties WHERE setup_completed_at IS NOT NULL ORDER BY id")).rows).toEqual([{ id: 101 }]);
  } finally { client.release(); await db.stop(); }
});
