import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import SettingsPage from "@/app/staff/(app)/settings/page";
import { withProperty } from "@/lib/db";
import { joinStaffProperty } from "@/lib/server/staff";
import { removeStaffByEmail } from "../../scripts/remove-staff";
import { startDatabase } from "../db/harness";

const a = "aaaaaaaa-0000-4000-8000-000000000001";
const b = "bbbbbbbb-0000-4000-8000-000000000002";
const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createAuthClient: async () => ({ auth: { getUser } }),
}));

let database: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  database = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.ownerPool.options.port}/postgres`);
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", undefined);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});
beforeEach(async () => {
  await database.ownerPool.query("TRUNCATE staff,audit_events CASCADE");
  await database.ownerPool.query("INSERT INTO staff(user_id,email) VALUES($1,'a@example.test'),($2,'b@example.test')", [a, b]);
  await database.ownerPool.query("UPDATE properties SET setup_completed_at=now() WHERE id=1");
  getUser.mockResolvedValue({
    data: { user: { id: b, email: "b@example.test", email_confirmed_at: "2026-01-01" } },
    error: null,
  });
});

async function removeDeskStaff() {
  const client = await database.ownerPool.connect();
  try {
    await removeStaffByEmail(client, "b@example.test");
  } finally {
    client.release();
  }
}

test("staff removed by the owner script cannot rejoin by running setup again", async () => {
  await removeDeskStaff();
  await expect(withProperty(1, () => joinStaffProperty({ userId: b, email: "b@example.test", name: null })))
    .rejects.toMatchObject({ code: "invalid_input" });
  const { rows } = await database.ownerPool.query(
    "SELECT user_id, removed_at IS NOT NULL AS removed FROM staff ORDER BY user_id",
  );
  expect(rows).toEqual([{ user_id: a, removed: false }, { user_id: b, removed: true }]);
});

test("an already authenticated staff member loses access to Settings immediately after owner removal", async () => {
  expect(renderToStaticMarkup(await SettingsPage())).toMatch(/<h1[^>]*>Settings<\/h1>/);
  await removeDeskStaff();
  await expect(SettingsPage()).rejects.toMatchObject({
    digest: expect.stringContaining(";/staff/setup?step=property;"),
  });
});

test("Settings offers lot, payment and password controls without a Staff section", async () => {
  const html = renderToStaticMarkup(await SettingsPage());
  expect(html).toContain("Save settings");
  expect(html).toContain("Payments");
  expect(html).toContain("Change password");
  expect(html).not.toMatch(/<h[1-6]\b[^>]*>\s*Staff\s*<\/h[1-6]>/i);
});
