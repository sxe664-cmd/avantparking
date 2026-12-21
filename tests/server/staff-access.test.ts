import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startDatabase } from "../db/harness";
let database: Awaited<ReturnType<typeof startDatabase>>;
vi.mock("../../lib/db", async original => ({ ...await original<typeof import("../../lib/db")>(), query: async (sql: string, params: unknown[]) => {
  const { rows } = await database.pool.query(sql,params);
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_,c: string) => c.toUpperCase()), value])));
} }));
import { joinStaffProperty, listStaff, listRemovedStaff, removeStaff, restoreStaff } from "../../lib/server/staff";
const a="aaaaaaaa-0000-4000-8000-000000000001", b="bbbbbbbb-0000-4000-8000-000000000002";
beforeAll(async () => { database=await startDatabase(); });
afterAll(async () => { await database?.stop(); });
beforeEach(async () => {
  await database.pool.query("TRUNCATE staff,audit_events CASCADE");
  await database.pool.query("INSERT INTO staff(user_id,email) VALUES($1,'a@example.test'),($2,'b@example.test')",[a,b]);
});
test("removed staff stay removed on setup retry and staff can explicitly restore them with one audit", async () => {
  await removeStaff(b,a);
  await expect(joinStaffProperty({userId:b,email:"b@example.test",name:null})).rejects.toMatchObject({code:"invalid_input"});
  expect((await listStaff()).map(member=>member.userId)).toEqual([a]);
  expect((await listRemovedStaff()).map(member=>member.userId)).toEqual([b]);
  await restoreStaff(b,a); await restoreStaff(b,a);
  expect((await listStaff()).map(member=>member.userId)).toEqual([a,b]);
  expect((await database.pool.query("SELECT action,permit_id,actor FROM audit_events ORDER BY created_at,id")).rows)
    .toEqual([{action:"staff_removed",permit_id:null,actor:a},{action:"staff_restored",permit_id:null,actor:a}]);
});
test("case changes cannot bypass self removal", async () => {
  await expect(removeStaff(a.toUpperCase(),a)).rejects.toMatchObject({code:"self_removal"});
  expect(await listStaff()).toHaveLength(2);
});
test("concurrent mutual removals leave one active staff member", async () => {
  const results=await Promise.allSettled([removeStaff(a,b),removeStaff(b,a)]);
  expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  expect(await listStaff()).toHaveLength(1);
});
test("a sole staff member cannot remove their own last membership", async () => {
  await removeStaff(b,a);
  await expect(removeStaff(a,a)).rejects.toMatchObject({code:"self_removal"});
  expect(await listStaff()).toHaveLength(1);
});
