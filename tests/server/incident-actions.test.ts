import { TERMS_VERSION } from "../../components/guest/quote-confirmation";
﻿import { beforeEach, afterEach, expect, test, vi } from "vitest";
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../app/(guest)/remember-permit", () => ({ rememberPermit: vi.fn() }));
vi.mock("../../lib/db", () => ({ DB_QUERY_BUDGET_MS: 6000, query: vi.fn(async () => []), unscopedQuery: vi.fn(async () => []), currentPropertyId: () => 1 }));
vi.mock("../../lib/server/auth", () => ({ requireStaff: async () => ({ userId: "staff", propertyId: 1 }),
  withStaff: (fn: (staff: unknown) => Promise<unknown>) => fn({ userId: "staff", email: "staff@example.test", propertyId: 1 }) }));
vi.mock("../../lib/server/property-scope", () => ({
  withPropertySlug: (_slug: string, fn: () => Promise<unknown>) => fn(), withPermitToken: (token: string, fn: (token: string) => Promise<unknown>) => fn(token), propertyBrand: async () => ({ slug: "sense28", name: "Sense28", hasLogo: false }),
}));
vi.mock("../../lib/server/mail-account", () => ({ SMTP_SEND_TIMEOUT_MS: 10000, saveMailAccount: vi.fn(), getMailAccount: vi.fn(), getMailAccountHealth: vi.fn(), sendTestEmail: vi.fn() }));
vi.mock("../../lib/server/settings", () => ({ getSettings: vi.fn() }));
vi.mock("../../lib/server/checkout", async original => ({
  startCheckout: vi.fn(), startExtension: vi.fn(), resumeCheckout: vi.fn(), releaseHold: vi.fn(),
  getPermitByToken: vi.fn(), settleCheckoutSession: vi.fn(), expectedReservationErrors: { ...(await original<typeof import("../../lib/server/checkout")>()).expectedReservationErrors, capacity_full: "Full" },
}));
import * as checkout from "../../lib/server/checkout";
import { getSettings } from "../../lib/server/settings";
import { getMailAccount, saveMailAccount, sendTestEmail } from "../../lib/server/mail-account";
import { registerAction, extendAction, resumeAction, releaseAction } from "../../app/(guest)/actions";
import { settleReturn } from "../../app/(guest)/p/[token]/settle-return";
import { saveEmailAccount, sendStaffTestEmail } from "../../app/staff/(app)/settings/mail-actions";
import { AppError } from "../../lib/server/errors";
import { flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import type { GuestPermit, Settings } from "../../lib/types";
const log = vi.spyOn(console, "error").mockImplementation(() => {});
const settings = { hourlyEnabled: true, hourlyRateCents: 300, hourlyDurations: [1], timezone: "America/New_York" , payWithinMinutes:30,lotDirections:"" } as Settings & {payWithinMinutes:number;lotDirections:string};
beforeEach(() => {
  vi.clearAllMocks(); resetIncidentLimits();
  vi.mocked(getSettings).mockRejectedValue(new Error("private@example.test PRIVATEPLATE"));
  vi.mocked(checkout.getPermitByToken).mockResolvedValue({ endsAt: "2027-01-01T00:00:00Z" } as GuestPermit);
});
afterEach(async () => { await flushIncidents(); });
function form() { const f = new FormData(); for (const [k,v] of Object.entries({accepted:"true",termsVersion:TERMS_VERSION,plate:"ABC123",make:"Toyota",email:"guest@example.test",mode:"hourly",quantity:"60",login:"smtp-login",address:"sender@example.test",senderName:"Hotel",smtpKey:"test-key"})) f.set(k,v); return f; }
test.each(["register", "extend", "resume", "release"])("unexpected %s failure reports through the real action", async action => {
  vi.mocked(checkout.resumeCheckout).mockRejectedValue(new Error());
  vi.mocked(checkout.releaseHold).mockRejectedValue(new Error());
  const result = action === "register" ? await registerAction("sense28", {ok:true},form()) : action === "extend" ? await extendAction("token",{ok:true},form()) : action === "resume" ? await resumeAction("token") : await releaseAction("token");
  expect(result).toMatchObject({ok:false,error:"Parking payments are temporarily unavailable. Please try again or contact the front desk."});
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"guest_checkout_failed"'));
});
test("known guest refusals and invalid forms are not incidents", async () => {
  vi.mocked(checkout.resumeCheckout).mockRejectedValue(new AppError("capacity_full","Full"));
  expect(await resumeAction("token")).toEqual({ok:false,error:"Full"});
  expect(await registerAction("sense28", {ok:true},new FormData())).toMatchObject({ok:false});
  expect(log).not.toHaveBeenCalled();
});
test("a guest refusal code is read once, so the guest sees the base wording", async () => {
  let reads = 0;
  const error = new AppError("capacity_full", "Full");
  Object.defineProperty(error, "code", { get: () => (reads++ ? "unknown_code" : "capacity_full") });
  vi.mocked(checkout.resumeCheckout).mockRejectedValue(error);
  expect(await resumeAction("token")).toEqual({ok:false,error:"Full"});
  expect(reads).toBe(1);
  expect(log).not.toHaveBeenCalled();
});
test("an AppError whose code reads as undefined keeps the base wording", async () => {
  const error = new AppError("capacity_full", "Full");
  Object.defineProperty(error, "code", { get: () => undefined });
  vi.mocked(checkout.resumeCheckout).mockRejectedValue(error);
  expect(await resumeAction("token")).toEqual({ok:false,error:"We couldn’t complete that request. Please try again or contact the front desk."});
});
test("return settlement retains failed result and reports", async () => {
  vi.mocked(checkout.settleCheckoutSession).mockRejectedValue(new Error());
  const permit = {orders:[{stripeSessionId:"cs_test_owned",status:"pending",stripeSessionClosedAt:null}]} as GuestPermit;
  expect(await settleReturn(permit,"cs_test_owned")).toBe("failed");
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"payment_settlement_failed"'));
});
test("email settings save retains wording and reports", async () => {
  vi.mocked(saveMailAccount).mockRejectedValue(new Error());
  expect(await saveEmailAccount(form())).toEqual({ok:false,error:"Email settings could not be saved. Try again."});
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"settings_save_failed"'));
});
test("test email reports an unexpected failure but not an expected refusal", async () => {
  vi.mocked(getMailAccount).mockRejectedValueOnce(new Error("private@example.test"));
  expect(await sendStaffTestEmail()).toEqual({ok:false,healthy:false,error:"The test email could not be sent. Try again."});
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"mail_delivery_failed"'));
  log.mockClear();
  vi.mocked(getMailAccount).mockResolvedValueOnce({ hasPassword: true } as never);
  vi.mocked(sendTestEmail).mockRejectedValueOnce(new AppError("mail_send_failed","Brevo could not send the email."));
  expect(await sendStaffTestEmail()).toEqual({ok:false,healthy:false,error:"Brevo could not send the email."});
  expect(log).not.toHaveBeenCalled();
});
test("valid quote reaches checkout creation failure", async () => {
  vi.mocked(getSettings).mockResolvedValue(settings);
  vi.mocked(checkout.startCheckout).mockRejectedValue(new Error());
  const f = form(); f.set("amountCents","300");
  const first = await registerAction("sense28", {ok:true},f);
  if ("updatedQuote" in first && first.updatedQuote) f.set("endsAt",first.updatedQuote.endsAt);
  expect(await registerAction("sense28", {ok:true},f)).toMatchObject({ok:false});
  expect(checkout.startCheckout).toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"guest_checkout_failed"'));
});
test("valid extension reaches checkout creation failure", async () => {
  vi.mocked(getSettings).mockResolvedValue(settings);
  vi.mocked(checkout.startExtension).mockRejectedValue(new Error());
  const f = form(); f.set("amountCents", "300");
  const first = await extendAction("token", {ok:true}, f);
  if ("updatedQuote" in first && first.updatedQuote) f.set("endsAt", first.updatedQuote.endsAt);
  expect(await extendAction("token", {ok:true}, f)).toMatchObject({ok:false});
  expect(checkout.startExtension).toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"guest_checkout_failed"'));
});

test("a property without payments returns its plain refusal without an incident", async () => {
  vi.mocked(checkout.resumeCheckout).mockRejectedValue(new AppError("payments_not_configured", "payments_not_configured"));
  expect(await resumeAction("token")).toEqual({ok:false,error:"This lot is not taking payments yet."});
  expect(log).not.toHaveBeenCalled();
});

test.each(["mail_password_required", "invalid_input"])("staff email refusal %s is not an incident", async code => {
  vi.mocked(saveMailAccount).mockRejectedValue(new AppError(code, "Check the email settings."));
  expect(await saveEmailAccount(form())).toMatchObject({ ok: false, error: "Check the email settings." });
  expect(log).not.toHaveBeenCalled();
});
