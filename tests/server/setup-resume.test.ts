import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), user: "first", completed: false, stripe: false, mail: false }));
vi.mock("@/lib/db", () => ({
  query: mocks.query, DB_QUERY_BUDGET_MS: 5000,
  withProperty: (_id: number, fn: () => unknown) => fn(),
  unscopedQuery: async () => [{ userId: mocks.user, propertyId: 7, email: "staff@example.test" }],
}));
vi.mock("@/lib/supabase/server", () => ({ createAuthClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: mocks.user, email: "staff@example.test", email_confirmed_at: "2026-01-01" } }, error: null }) } }) }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));
import { requireStaff } from "@/lib/server/auth";
import SetupPage from "@/app/staff/setup/page";
import { finishSetup } from "@/app/staff/setup/actions";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
beforeEach(() => {
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  mocks.user = "first"; mocks.completed = false; mocks.stripe = false; mocks.mail = false;
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("UPDATE properties")) { mocks.completed = true; return []; }
    return [{ lotSaved: true, completed: mocks.completed, stripeSaved: mocks.stripe, mailSaved: mocks.mail }];
  });
});
it("a saved lot resumes payments in a new session with no progress cookie", async () => {
  await expect(SetupPage()).rejects.toThrow(/^\/staff\/setup\/payments$/);
  await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\/payments$/);
});
it("saved Stripe resumes email and saved email resumes the sign", async () => {
  mocks.stripe = true;
  await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\/email$/);
  mocks.mail = true;
  await expect(requireStaff()).rejects.toThrow(/^\/staff\/setup\/sign$/);
});
it("Go to dashboard releases later sessions and a second member at the property", async () => {
  await expect(finishSetup()).rejects.toThrow(/^\/staff$/);
  await expect(requireStaff()).resolves.toMatchObject({ userId: "first" });
  await expect(SetupPage()).rejects.toThrow(/^\/staff$/);
  mocks.user = "second";
  await expect(requireStaff()).resolves.toMatchObject({ userId: "second" });
});

vi.mock("@/lib/server/staff", () => ({ joinStaffProperty: vi.fn() }));
vi.mock("@/app/staff/(app)/settings/payment-actions", () => ({ savePaymentAccount: vi.fn() }));
vi.mock("@/app/staff/(app)/settings/mail-actions", () => ({ saveEmailAccount: vi.fn() }));
