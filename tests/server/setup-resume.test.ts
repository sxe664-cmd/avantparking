import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
const mocks = vi.hoisted(() => ({ user: "first" }));
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
vi.mock("@/lib/supabase/server", () => ({ createAuthClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: mocks.user, email: "staff@example.test", email_confirmed_at: "2026-01-01" } }, error: null }) } }) }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));
import { requireStaff } from "@/lib/server/auth";
import SetupPage from "@/app/staff/setup/page";
import { finishSetup } from "@/app/staff/setup/actions";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
beforeEach(() => {
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  mocks.user = "first";
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ('first','staff@example.test',1),('second','staff@example.test',1)");
});
afterEach(() => { sql.close(); db.stop(); vi.unstubAllEnvs(); });

it("a saved lot resumes payments in a new session with no progress cookie", async () => {
  await expect(SetupPage()).rejects.toThrow(/^\/staff\/setup\/payments$/);
  await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\/payments$/);
});
it("saved Stripe resumes the sign without an email setup step", async () => {
  sql.query("INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,updated_at) VALUES (1,'saved-key',0,at(0))");
  await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\/sign$/);
});
it("Go to dashboard releases later sessions and a second member at the property", async () => {
  await expect(finishSetup()).rejects.toThrow(/^\/staff$/);
  await expect(requireStaff()).resolves.toMatchObject({ userId: "first" });
  await expect(SetupPage()).rejects.toThrow(/^\/staff$/);
  mocks.user = "second";
  await expect(requireStaff()).resolves.toMatchObject({ userId: "second" });
});

vi.mock("@/app/staff/(app)/settings/payment-actions", () => ({ savePaymentAccount: vi.fn() }));
