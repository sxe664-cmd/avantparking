import { withProperty } from "@/lib/db";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const mocks = vi.hoisted(() => ({ payment: vi.fn(), stripe: vi.fn(), jar: new Map<string, string>(), set: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (key: string) => mocks.jar.has(key) ? { value: mocks.jar.get(key) } : undefined, set: mocks.set }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); }, notFound: () => { throw new Error("not found"); } }));
vi.mock("@/lib/server/auth", () => ({ withStaff: (fn: (staff: unknown) => Promise<unknown>) => withProperty(1, () => fn({ userId: "staff", propertyId: 1 })), findStaff: vi.fn(), hasParkingSettings: vi.fn(), requireVerifiedStaffUser: vi.fn(), setupProperty: vi.fn() }));
vi.mock("@/app/staff/(app)/settings/payment-actions", () => ({ savePaymentAccount: mocks.payment }));
vi.mock("@/lib/server/stripe-account", () => ({ getStripeAccount: mocks.stripe }));
vi.mock("@/lib/server/mail-account", () => ({ sendAccountEmail: vi.fn() }));
vi.mock("@/app/staff/setup/state", () => ({ setupDestination: async () => "/staff/setup/payments" }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("@/lib/server/property-scope", () => ({ propertyBrand: async () => ({ name: "Palm House", slug: "palm", hasLogo: true }) }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ hourlyEnabled: true, overnightEnabled: true, hourlyRateCents: 300, nightlyRateCents: 2000 }) }));
vi.mock("@/components/staff/settings/qr-code", () => ({ getGuestQrCode: async () => ({ url: "https://parking.test/palm", png: "data:image/png;base64,AA" }), qrConfigurationWarning: "Missing address" }));
import { saveSetupPayments, finishSetup, setupPaymentsReady, setupHasPermits } from "@/app/staff/setup/actions";
import SetupScreen from "@/app/staff/setup/[step]/page";
beforeEach(() => { db = startDatabase(); sql = openSql(db.file); vi.clearAllMocks(); mocks.jar.clear(); mocks.set.mockImplementation((key: string, value: string) => mocks.jar.set(key, value)); });
afterEach(() => { sql.close(); db.stop(); });
it("checks Stripe and sends a ready account directly to the sign", async () => {
  const form = new FormData(); form.set("secretKey", "provided-key");
  mocks.jar.set("setup-progress-staff-7", "payments");
  mocks.payment.mockResolvedValue({ ok: true, data: { chargesEnabled: true } });
  await expect(saveSetupPayments("", form)).rejects.toThrow("/staff/setup/sign");
  expect(mocks.payment).toHaveBeenCalledWith(form);
});
it("shows the exact rejected key and restricted account errors", async () => {
  mocks.payment.mockResolvedValue({ ok: false, error: "Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again." });
  expect(await saveSetupPayments("", new FormData())).toBe("Stripe did not accept that key. Copy it again from Stripe.");
  mocks.payment.mockResolvedValue({ ok: true, data: { chargesEnabled: false } });
  expect(await saveSetupPayments("", new FormData())).toBe("Stripe needs a few more details on this account. Finish them in Stripe.");
});
it("redirects the old email setup URL to the sign", async () => {
  await expect(SetupScreen({ params: Promise.resolve({ step: "email" }) })).rejects.toThrow("/staff/setup/sign");
});
it("completes setup when going to the dashboard", async () => {
  await expect(finishSetup()).rejects.toThrow(/^\/staff$/);
  const completed = sql.query("SELECT setup_completed_at FROM properties").rows[0].setup_completed_at;
  expect(completed).toEqual(expect.any(String));
  await expect(finishSetup()).rejects.toThrow(/^\/staff$/);
  expect(sql.query("SELECT setup_completed_at FROM properties").rows[0].setup_completed_at).toBe(completed);
});
it("reads current payment readiness for each dashboard update", async () => {
  mocks.stripe.mockResolvedValue(null); expect(await setupPaymentsReady()).toBe(false);
  mocks.stripe.mockResolvedValue({ chargesEnabled: false }); expect(await setupPaymentsReady()).toBe(false);
  mocks.stripe.mockResolvedValue({ chargesEnabled: true }); expect(await setupPaymentsReady()).toBe(true);
});
it.each(["payments", "sign"])("renders %s with property identity and progress", async step => {
  const html = renderToStaticMarkup(await SetupScreen({ params: Promise.resolve({ step }) }));
  expect(html).toContain("Palm House"); expect(html).toContain("/palm/logo");
  if (step === "payments") {
    expect(html).toContain("4 of 5"); expect(html).toContain("Save and check"); expect(html).not.toContain("Starts with sk_"); expect(html).toContain("Skip for now");
    expect(html).toContain('href="/staff/setup/sign"'); expect(html).not.toContain("/staff/setup/email");
  } else {
    expect(html).toContain("5 of 5"); expect(html).toContain("Print sign"); expect(html).toContain("Go to dashboard"); expect(html).toContain("parking.test/palm"); expect(html).toContain("$3.00 per hour"); expect(html).toContain("Scan the code");
  }
});

it("offers one primary action on the sign screen and an outline print button", async () => {
  const html = renderToStaticMarkup(await SetupScreen({ params: Promise.resolve({ step: "sign" }) }));
  const print = html.match(/<button[^>]*data-variant="outline"[^>]*>(?:(?!<\/button>)[\s\S])*?Print sign<\/button>/);
  expect(print).not.toBeNull();
  expect(html).toMatch(/<button[^>]*data-variant="default"[^>]*>Go to dashboard<\/button>/);
  expect(html.match(/data-variant="default"/g)).toHaveLength(1);
});

it("reads whether any permit exists for the staff property", async () => {

  expect(await setupHasPermits()).toBe(false);
  sql.query("INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id) VALUES (uuid(),uuid(),'ABC123','Test','guest@example.test','hourly','active','manual',at(0),at(3600),at(0),1)");
  expect(await setupHasPermits()).toBe(true);
});
