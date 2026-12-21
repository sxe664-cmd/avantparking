import { expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { runMigration } from "../../scripts/setup-supabase";
import { seedOtherProperties, startDatabase } from "./harness";

test("refunds that failed before migration 0033 are marked handled, so a deploy replays no alerts", async () => {
  const db = await startDatabase("0033_refund_alert_delivery.sql");
  try {
    await seedOtherProperties(db.ownerPool);
    const [{ id }] = (await db.ownerPool.query(`
      INSERT INTO refunds(property_id, order_id, amount_cents, reason, status)
      SELECT property_id, id, 100, 'old failure', 'failed' FROM orders WHERE property_id=101 LIMIT 1 RETURNING id`)).rows;
    const client = await db.ownerPool.connect();
    try { await runMigration(client, await readFile("supabase/migrations/0033_refund_alert_delivery.sql", "utf8")); }
    finally { client.release(); }
    const receipts = await db.ownerPool.query(
      "SELECT fingerprint FROM incident_alert_limits WHERE kind='refund_failed' AND delivered_at IS NOT NULL ORDER BY fingerprint");
    expect(receipts.rows).toEqual([
      { fingerprint: `[101,"refund_failed","${id}"]` },
      { fingerprint: `[101,"refund_failed","${id}"]:email` },
    ]);
  } finally { await db.stop(); }
});
