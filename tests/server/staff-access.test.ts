import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import SettingsPage from "@/app/staff/(app)/settings/page";
import { withProperty } from "@/lib/db";
import { withStaff } from "@/lib/server/auth";
import { joinProperty, removeStaff } from "@/lib/server/property-records";
import { transaction, transactionAcrossProperties } from "@/lib/sqlite";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

const a = "aaaaaaaa-0000-4000-8000-000000000001";
const b = "bbbbbbbb-0000-4000-8000-000000000002";
const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createAuthClient: async () => ({ auth: { getUser } }),
}));

let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
let loginExists: boolean;
beforeAll(() => {
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", undefined);
  // Like Supabase, a session only resolves while its login still exists.
  getUser.mockImplementation(async () => loginExists
    ? { data: { user: { id: b, email: "b@example.test", email_confirmed_at: "2026-01-01" } }, error: null }
    : { data: { user: null }, error: { message: "User from sub claim in JWT does not exist", status: 403, code: "user_not_found" } });
});
afterAll(() => vi.unstubAllEnvs());
beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES($1,'a@example.test',1),($2,'b@example.test',1)", [a, b]);
  sql.query("UPDATE main.properties SET setup_completed_at=at(0) WHERE id=1");
  loginExists = true;
});
afterEach(() => {
  sql.close();
  db.stop();
});

function removeDeskStaff() {
  transactionAcrossProperties(tx => removeStaff(tx, "b@example.test"));
  loginExists = false;
}

test("removing staff signs out their open session at once", async () => {
  expect(renderToStaticMarkup(await SettingsPage())).toMatch(/<h1[^>]*>Settings<\/h1>/);
  removeDeskStaff();
  expect(sql.query("SELECT user_id FROM main.staff WHERE user_id=$1", [b]).rows).toEqual([]);
  await expect(SettingsPage()).rejects.toMatchObject({ digest: expect.stringContaining(";/staff/login") });
});

test("a removed person who signs up again joins their property like anyone new", async () => {
  removeDeskStaff();
  loginExists = true;
  expect(await withProperty(1, async () => transaction(tx => joinProperty(tx, { userId: b, email: "b@example.test", name: null }))))
    .toBe(true);
  expect(sql.query("SELECT user_id,email,name,property_id FROM main.staff WHERE user_id=$1", [b]).rows)
    .toEqual([{ user_id: b, email: "b@example.test", name: null, property_id: 1 }]);
  expect(renderToStaticMarkup(await SettingsPage())).toMatch(/<h1[^>]*>Settings<\/h1>/);
});

test("Settings offers lot, payment and password controls without a Staff section", async () => {
  const html = renderToStaticMarkup(await SettingsPage());
  expect(html).toContain("Save settings");
  expect(html).toContain("Payments");
  expect(html).toContain("Change password");
  expect(html).not.toMatch(/<h[1-6]\b[^>]*>\s*Staff\s*<\/h[1-6]>/i);
});

test("a staff request runs at the property on the staff row", async () => {
  sql.query("UPDATE main.staff SET property_id=101 WHERE user_id=$1", [b]);
  expect(await withStaff(async () => transaction(tx => tx.query("SELECT id FROM permits")))).toEqual([{ id: "permit-101" }]);
});
