import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { startDatabase } from "./harness";
import { removeStaffByEmail } from "../../scripts/remove-staff";

const desk = "aaaaaaaa-0000-4000-8000-000000000001";
const other = "bbbbbbbb-0000-4000-8000-000000000002";
let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { db = await startDatabase(); });
afterAll(async () => { await db?.stop(); });
beforeEach(async () => {
  await db.ownerPool.query("TRUNCATE staff, audit_events, refunds, orders, permits CASCADE; DELETE FROM auth.users");
  await db.ownerPool.query("INSERT INTO auth.users(id,email) VALUES($1,'Desk@example.test'),($2,'desk@example.test.other')", [desk, other]);
  await db.ownerPool.query("INSERT INTO staff(user_id,email) VALUES($1,'Desk@example.test'),($2,'desk@example.test.other')", [desk, other]);
});

async function remove(email: string) {
  const client = await db.ownerPool.connect();
  try { return await removeStaffByEmail(client, email); } finally { client.release(); }
}

test("removal deletes exactly that person's login and staff row and audits it", async () => {
  await expect(remove("desk@example")).rejects.toThrow("No login exists");
  expect(await remove(" DESK@example.test ")).toEqual({ propertyName: "Sense28" });
  expect((await db.ownerPool.query("SELECT id::text FROM auth.users")).rows).toEqual([{ id: other }]);
  expect((await db.ownerPool.query("SELECT user_id::text FROM staff")).rows).toEqual([{ user_id: other }]);
  expect((await db.ownerPool.query("SELECT property_id, actor, action, details FROM audit_events")).rows).toEqual([
    { property_id: 1, actor: "owner", action: "staff_removed", details: { userId: desk, email: "desk@example.test" } },
  ]);
  await expect(remove("desk@example.test")).rejects.toThrow("No login exists");
});

test("permits and refunds the person made stay, with the staff link cleared", async () => {
  const { rows: [permit] } = await db.ownerPool.query(`INSERT INTO permits(plate,make,email,mode,status,source,starts_at,ends_at,created_by)
    VALUES('DESK1','Toyota','guest@example.test','hourly','active','manual',now(),now()+interval '1 hour',$1) RETURNING id`, [desk]);
  const { rows: [order] } = await db.ownerPool.query(`INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at)
    VALUES($1,'initial','offline',60,'hourly',300,300,now()+interval '1 hour','paid',now()) RETURNING id`, [permit.id]);
  await db.ownerPool.query("INSERT INTO refunds(order_id,amount_cents,reason,status,staff_id) VALUES($1,100,'Left early','succeeded',$2)", [order.id, desk]);
  await remove("desk@example.test");
  expect((await db.ownerPool.query("SELECT plate, created_by FROM permits")).rows).toEqual([{ plate: "DESK1", created_by: null }]);
  expect((await db.ownerPool.query("SELECT amount_cents, staff_id FROM refunds")).rows).toEqual([{ amount_cents: 100, staff_id: null }]);
});

test("a login that never picked a property is deleted without an audit row", async () => {
  await db.ownerPool.query("DELETE FROM staff WHERE user_id=$1", [desk]);
  expect(await remove("desk@example.test")).toEqual({ propertyName: null });
  expect((await db.ownerPool.query("SELECT count(*)::int AS n FROM auth.users WHERE id=$1", [desk])).rows[0].n).toBe(0);
  expect((await db.ownerPool.query("SELECT count(*)::int AS n FROM audit_events")).rows[0].n).toBe(0);
});
