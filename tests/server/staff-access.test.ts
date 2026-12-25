import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startDatabase } from "../db/harness";
let database: Awaited<ReturnType<typeof startDatabase>>;
vi.mock("../../lib/db", async original => ({ ...await original<typeof import("../../lib/db")>(), query: async (sql: string, params: unknown[]) => {
  const { rows } = await database.pool.query(sql,params);
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_,c: string) => c.toUpperCase()), value])));
} }));
import { joinStaffProperty } from "../../lib/server/staff";
import { removeStaffByEmail } from "../../scripts/remove-staff";
const listStaff = async () => (await database.pool.query("SELECT user_id AS \"userId\" FROM staff WHERE removed_at IS NULL ORDER BY lower(email),user_id")).rows;
const listRemovedStaff = async () => (await database.pool.query("SELECT user_id AS \"userId\" FROM staff WHERE removed_at IS NOT NULL ORDER BY lower(email),user_id")).rows;
const a="aaaaaaaa-0000-4000-8000-000000000001", b="bbbbbbbb-0000-4000-8000-000000000002";
beforeAll(async () => { database=await startDatabase(); });
afterAll(async () => { await database?.stop(); });
beforeEach(async () => {
  await database.pool.query("TRUNCATE staff,audit_events CASCADE");
  await database.pool.query("INSERT INTO staff(user_id,email) VALUES($1,'a@example.test'),($2,'b@example.test')",[a,b]);
});
test("staff removed by the owner script cannot rejoin by running setup again", async () => {
  const client = await database.ownerPool.connect();
  try { await removeStaffByEmail(client, "b@example.test"); } finally { client.release(); }
  await expect(joinStaffProperty({userId:b,email:"b@example.test",name:null})).rejects.toMatchObject({code:"invalid_input"});
  expect((await listStaff()).map(member=>member.userId)).toEqual([a]);
  expect((await listRemovedStaff()).map(member=>member.userId)).toEqual([b]);
});
