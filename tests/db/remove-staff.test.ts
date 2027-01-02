import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { openSql } from "../sqlite/sql";
import { startDatabase as startSqlite } from "../sqlite/harness";
import { startDatabase } from "./harness";
import { removeStaffByEmail } from "../../scripts/remove-staff";

const desk = "aaaaaaaa-0000-4000-8000-000000000001";
const other = "bbbbbbbb-0000-4000-8000-000000000002";
// The login is still Supabase's; the staff row is ours.
let db: Awaited<ReturnType<typeof startDatabase>>;
let app: ReturnType<typeof startSqlite>;
let sql: ReturnType<typeof openSql>;
beforeAll(async () => { db = await startDatabase(); });
afterAll(async () => { await db?.stop(); });
beforeEach(async () => {
  await db.ownerPool.query("DELETE FROM auth.users");
  app = startSqlite();
  sql = openSql(app.file);
  await db.ownerPool.query("INSERT INTO auth.users(id,email) VALUES($1,'Desk@example.test'),($2,'desk@example.test.other')", [desk, other]);
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES($1,'Desk@example.test',1),($2,'desk@example.test.other',1)", [desk, other]);
});
afterEach(() => { sql.close(); app.stop(); });

async function remove(email: string) {
  const client = await db.ownerPool.connect();
  try { return await removeStaffByEmail(client, email); } finally { client.release(); }
}

test("removal deletes exactly that person's login and staff row and audits it", async () => {
  await expect(remove("desk@example")).rejects.toThrow("No login exists");
  expect(await remove(" DESK@example.test ")).toEqual({ propertyName: "Sense28" });
  expect((await db.ownerPool.query("SELECT id::text FROM auth.users")).rows).toEqual([{ id: other }]);
  expect(sql.query("SELECT user_id FROM staff").rows).toEqual([{ user_id: other }]);
  expect(sql.query("SELECT property_id, actor, action, details FROM audit_events").rows.map(row => ({ ...row, details: JSON.parse(row.details) }))).toEqual([
    { property_id: 1, actor: "owner", action: "staff_removed", details: { userId: desk, email: "desk@example.test" } },
  ]);
  await expect(remove("desk@example.test")).rejects.toThrow("No login exists");
});

test("permits and refunds the person made stay, with the staff link cleared", async () => {
  const { rows: [permit] } = sql.query(`INSERT INTO main.permits(id,code,property_id,plate,make,email,mode,status,source,starts_at,ends_at,created_at,created_by)
    VALUES(uuid(),'DESK1',1,'DESK1','Toyota','guest@example.test','hourly','active','manual',at(0),at(3600),at(0),$1) RETURNING id`, [desk]);
  const { rows: [order] } = sql.query(`INSERT INTO main.orders(id,property_id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at,created_at)
    VALUES(uuid(),1,$1,'initial','offline',60,'hourly',300,300,at(3600),'paid',at(0),at(0)) RETURNING id`, [permit.id]);
  sql.query("INSERT INTO main.refunds(id,property_id,order_id,amount_cents,reason,status,staff_id,created_at) VALUES(uuid(),1,$1,100,'Left early','succeeded',$2,at(0))", [order.id, desk]);
  await remove("desk@example.test");
  expect(sql.query("SELECT plate, created_by FROM permits").rows).toEqual([{ plate: "DESK1", created_by: null }]);
  expect(sql.query("SELECT amount_cents, staff_id FROM refunds").rows).toEqual([{ amount_cents: 100, staff_id: null }]);
});

test("a login that never picked a property is deleted without an audit row", async () => {
  sql.query("DELETE FROM main.staff WHERE user_id=$1", [desk]);
  expect(await remove("desk@example.test")).toEqual({ propertyName: null });
  expect((await db.ownerPool.query("SELECT count(*)::int AS n FROM auth.users WHERE id=$1", [desk])).rows[0].n).toBe(0);
  expect(sql.query("SELECT count(*) AS n FROM audit_events").rows[0].n).toBe(0);
});

test("a login that cannot be deleted keeps the staff row", async () => {
  const client = await db.ownerPool.connect();
  const query = client.query.bind(client) as (sql: string, params?: unknown[]) => Promise<unknown>;
  const failing = { query: async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("DELETE FROM auth.users")) throw new Error("Supabase refused");
    return query(sql, params);
  } } as unknown as typeof client;
  try { await expect(removeStaffByEmail(failing, "desk@example.test")).rejects.toThrow("Supabase refused"); } finally { client.release(); }
  expect(sql.query("SELECT user_id FROM staff WHERE user_id=$1", [desk]).rows).toHaveLength(1);
});
