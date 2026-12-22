import { query } from "@/lib/db";
import { beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
const mocks = vi.hoisted(() => ({ payment: vi.fn(), email: vi.fn(), stripe: vi.fn(), jar: new Map<string, string>(), set: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (key: string) => mocks.jar.has(key) ? { value: mocks.jar.get(key) } : undefined, set: mocks.set }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); }, notFound: () => { throw new Error("not found"); } }));
vi.mock("@/lib/server/auth", () => ({ withStaff: (fn: (staff: unknown) => unknown) => fn({ userId: "staff", propertyId: 7 }), findStaff: vi.fn(), hasParkingSettings: vi.fn(), requireVerifiedStaffUser: vi.fn(), setupProperty: vi.fn() }));
vi.mock("@/app/staff/(app)/settings/payment-actions", () => ({ savePaymentAccount: mocks.payment }));
vi.mock("@/app/staff/(app)/settings/mail-actions", () => ({ saveEmailAccount: mocks.email }));
vi.mock("@/lib/server/stripe-account", () => ({ getStripeAccount: mocks.stripe }));
vi.mock("@/lib/server/staff", () => ({ joinStaffProperty: vi.fn() }));
vi.mock("@/lib/server/mail-account", () => ({ sendAccountEmail: vi.fn() }));
vi.mock("@/lib/db", () => ({ query: vi.fn().mockResolvedValue([]), withProperty: vi.fn() }));
vi.mock("@/app/staff/setup/state", () => ({ setupDestination: async () => "/staff/setup/payments" }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("@/lib/server/property-scope", () => ({ propertyBrand: async () => ({ name: "Palm House", slug: "palm", hasLogo: true }) }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ hourlyEnabled: true, overnightEnabled: true, hourlyRateCents: 300, nightlyRateCents: 2000 }) }));
vi.mock("@/components/staff/settings/qr-code", () => ({ getGuestQrCode: async () => ({ url: "https://parking.test/palm", png: "data:image/png;base64,AA" }), qrConfigurationWarning: "Missing address" }));
import { saveSetupPayments, saveSetupEmail, finishSetup, setupPaymentsReady, setupHasPermits } from "@/app/staff/setup/actions";
import SetupScreen from "@/app/staff/setup/[step]/page";
beforeEach(() => { vi.clearAllMocks(); mocks.jar.clear(); mocks.set.mockImplementation((key: string, value: string) => mocks.jar.set(key, value)); });
it("checks Stripe and sends a ready account to guest emails", async () => {
  const form = new FormData(); form.set("secretKey", "provided-key");
  mocks.jar.set("setup-progress-staff-7", "payments");
  mocks.payment.mockResolvedValue({ ok: true, data: { chargesEnabled: true } });
  await expect(saveSetupPayments("", form)).rejects.toThrow("/staff/setup/email");
  expect(mocks.payment).toHaveBeenCalledWith(form);
});
it("shows the exact rejected key and restricted account errors", async () => {
  mocks.payment.mockResolvedValue({ ok: false, error: "Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again." });
  expect(await saveSetupPayments("", new FormData())).toBe("Stripe did not accept that key. Copy it again from Stripe.");
  mocks.payment.mockResolvedValue({ ok: true, data: { chargesEnabled: false } });
  expect(await saveSetupPayments("", new FormData())).toBe("Stripe needs a few more details on this account. Finish them in Stripe.");
});
it.each(["Brevo did not accept that login and key. Check both and try again.", "Brevo does not allow sending from that address yet. Verify it in Brevo."])("keeps email setup open for %s", async error => {
  mocks.email.mockResolvedValue({ ok: true, testError: error });
  expect(await saveSetupEmail("", new FormData())).toBe(error);
});
it("sends a test through the existing email action and opens the sign", async () => {
  mocks.jar.set("setup-progress-staff-7", "email"); mocks.email.mockResolvedValue({ ok: true });
  const form = new FormData(); form.set("address", "parking@example.test");
  await expect(saveSetupEmail("", form)).rejects.toThrow("/staff/setup/sign");
  expect(mocks.email).toHaveBeenCalledWith(form);
});
it("keeps skipped payments unfinished until dashboard completion", async () => {
  mocks.jar.set("setup-progress-staff-7", "payments"); mocks.email.mockResolvedValue({ ok: true });
  await expect(saveSetupEmail("", new FormData())).rejects.toThrow("/staff/setup/sign");
  await expect(finishSetup()).rejects.toThrow(/^\/staff$/);
  expect(query).toHaveBeenCalledWith(expect.stringContaining("setup_completed_at IS NULL"));
});
it("reads current payment readiness for each dashboard update", async () => {
  mocks.stripe.mockResolvedValue(null); expect(await setupPaymentsReady()).toBe(false);
  mocks.stripe.mockResolvedValue({ chargesEnabled: false }); expect(await setupPaymentsReady()).toBe(false);
  mocks.stripe.mockResolvedValue({ chargesEnabled: true }); expect(await setupPaymentsReady()).toBe(true);
});
it.each(["payments", "email", "sign"])("renders %s with property identity and progress", async step => {
  const html = renderToStaticMarkup(await SetupScreen({ params: Promise.resolve({ step }) }));
  expect(html).toContain("Palm House"); expect(html).toContain("/palm/logo");
  if (step === "payments") {
    expect(html).toContain("4 of 6"); expect(html).toContain("Save and check"); expect(html).toContain("https://dashboard.stripe.com/apikeys"); expect(html).toContain("Skip for now");
  } else if (step === "email") {
    expect(html).toContain("5 of 6"); expect(html).toContain("Save and send a test"); expect(html).toContain("https://app.brevo.com/settings/keys/smtp"); expect(html.match(/<input/g)).toHaveLength(3);
  } else {
    expect(html).toContain("6 of 6"); expect(html).toContain("Print sign"); expect(html).toContain("Go to dashboard"); expect(html).toContain("parking.test/palm"); expect(html).toContain("$3.00 per hour"); expect(html).toContain("Scan the QR code");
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
  vi.mocked(query).mockResolvedValueOnce([{ hasPermits: false }]);
  expect(await setupHasPermits()).toBe(false);
  vi.mocked(query).mockResolvedValueOnce([{ hasPermits: true }]);
  expect(await setupHasPermits()).toBe(true);
});
