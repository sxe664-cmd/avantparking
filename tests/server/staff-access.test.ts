import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { startDatabase } from "../db/harness";
import { query, withProperty } from "../../lib/db";
import { joinStaffProperty, listStaff, removeStaff } from "../../lib/server/staff";
import { requireStaff } from "../../lib/server/auth";
import { joinProperty, saveLot } from "../../app/staff/setup/actions";
import { getSettings, updateSettings } from "../../lib/server/settings";
import { saveMailAccount } from "../../lib/server/mail-account";
import { smtpAccount } from "./fake-smtp";

let database: Awaited<ReturnType<typeof startDatabase>>;
const actor = "00000000-0000-4000-8000-000000000071";
const target = "00000000-0000-4000-8000-000000000072";
const other = "00000000-0000-4000-8000-000000000073";
vi.mock("../../lib/supabase/server", () => ({ createAuthClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: target, email: "target@example.com", email_confirmed_at: "2026-01-01" } }, error: null }) } }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
beforeAll(async () => {
  database = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.pool.options.port}/postgres`);
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.com");
  vi.stubEnv("MAIL_SECRET_KEY", "test-only-encryption-secret-32-characters");
  await database.ownerPool.query("INSERT INTO auth.users(id,email) VALUES($1,'actor@example.com'),($2,'target@example.com'),($3,'other@example.com')", [actor, target, other]);
  await database.ownerPool.query("INSERT INTO staff(user_id,email,property_id) VALUES($1,'actor@example.com',1),($2,'target@example.com',1),($3,'other@example.com',101)", [actor, target, other]);
}, 120000);
afterAll(async () => { vi.unstubAllEnvs(); await database?.stop(); });

const inLot = <T>(fn: () => Promise<T>) => withProperty(1, fn);
const audit = async (action: string) => (await database.ownerPool.query("SELECT actor,action,property_id,permit_id FROM audit_events WHERE action=$1", [action])).rows;

test("staff listing is limited to the selected property", async () => {
  expect((await inLot(listStaff)).map(s => s.userId)).toEqual([actor, target]);
  expect((await withProperty(101, listStaff)).map(s => s.userId)).toEqual([other]);
});

test("removal preserves history, refuses the next request, cannot remove yourself or another property, and audits once", async () => {
  await expect(requireStaff()).resolves.toMatchObject({ userId: target });
  await expect(inLot(() => removeStaff(actor, actor))).rejects.toMatchObject({ code: "invalid_input" });
  await inLot(() => removeStaff(other, actor));
  expect((await database.ownerPool.query("SELECT removed_at FROM staff WHERE user_id=$1", [other])).rows[0].removed_at).toBeNull();
  await inLot(() => removeStaff(target, actor));
  await inLot(() => removeStaff(target, actor));
  expect((await inLot(listStaff)).map(s => s.userId)).toEqual([actor]);
  await expect(requireStaff()).rejects.toThrow("/staff/setup");
  expect(await audit("staff_removed")).toEqual([{ actor, action: "staff_removed", property_id: 1, permit_id: null }]);
  expect((await database.ownerPool.query("SELECT user_id FROM staff WHERE user_id=$1", [target])).rows).toHaveLength(1);
  const form = new FormData();
  form.set("propertyId", "1");
  await expect(joinProperty("", form)).rejects.toThrow("/staff/setup");
  await inLot(() => joinStaffProperty({ userId: target, email: "target@example.com", name: "Target" }));
  expect((await inLot(listStaff)).map(s => s.userId)).toEqual([actor, target]);
  expect(await audit("staff_joined")).toEqual([{ actor: target, action: "staff_joined", property_id: 1, permit_id: null }]);
  await expect(requireStaff()).resolves.toMatchObject({ userId: target });
});

test("settings and both email save paths audit once with the acting staff member", async () => {
  const settings = await inLot(getSettings);
  await inLot(() => updateSettings({ ...settings, capacity: 42 }, actor));
  expect(await inLot(getSettings)).toMatchObject({ capacity: 42 });
  expect(await audit("settings_saved")).toEqual([{ actor, action: "settings_saved", property_id: 1, permit_id: null }]);
  await inLot(() => saveMailAccount(smtpAccount, actor));
  expect(await audit("email_account_saved")).toEqual([{ actor, action: "email_account_saved", property_id: 1, permit_id: null }]);
  await inLot(() => saveMailAccount({ ...smtpAccount, smtpKey: undefined, senderName: "New name" }, target));
  expect(await audit("email_account_saved")).toEqual([
    { actor, action: "email_account_saved", property_id: 1, permit_id: null },
    { actor: target, action: "email_account_saved", property_id: 1, permit_id: null },
  ]);
});

test("setup persists the entered lot name", async () => {
  await database.ownerPool.query("DELETE FROM settings WHERE property_id=1");
  const form = new FormData();
  for (const [key, value] of Object.entries({ lotName: "West lot", capacity: "7", hourlyRateCents: "3", nightlyRateCents: "20" })) form.set(key, value);
  await expect(saveLot("", form)).rejects.toThrow("/staff");
  expect(await inLot(() => query("SELECT lot_name, capacity FROM settings"))).toEqual([{ lotName: "West lot", capacity: 7 }]);
});
