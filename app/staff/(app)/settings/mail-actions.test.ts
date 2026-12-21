import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/auth", () => {
  const requireStaff = vi.fn();
  return { requireStaff, withStaff: async (fn: (staff: unknown) => unknown) => fn(await requireStaff()) };
});
vi.mock("@/lib/server/mail-account", () => ({ getMailAccount: vi.fn(), getMailAccountHealth: vi.fn(), saveMailAccount: vi.fn(), sendTestEmail: vi.fn() }));

import { requireStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, getMailAccountHealth, saveMailAccount, sendTestEmail } from "@/lib/server/mail-account";
import { saveEmailAccount, sendStaffTestEmail } from "./mail-actions";
import { EmailForm } from "@/components/staff/settings/email-form";
import { fakeMail } from "@/tests/e2e/local-stack";

const account = { login: fakeMail.login, address: fakeMail.address, senderName: "Hotel Parking", replyTo: fakeMail.address, hasPassword: true, healthy: true };
function form(password: string = fakeMail.key) {
  const data = new FormData();
  data.set("login", account.login);
  data.set("address", account.address);
  data.set("senderName", account.senderName);
  data.set("smtpKey", password);
  return data;
}

describe("email settings actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireStaff).mockResolvedValue({ userId: "staff-id", email: "staff@hotel.com", propertyId: 1 });
    vi.mocked(getMailAccount).mockResolvedValue(account);
    vi.mocked(getMailAccountHealth).mockResolvedValue(true);
    vi.mocked(saveMailAccount).mockResolvedValue(account);
  });

  it("saves validated input without returning the password, even if the service includes extra fields", async () => {
    const serviceResult = { ...account, smtpKey: fakeMail.key };
    vi.mocked(saveMailAccount).mockResolvedValue(serviceResult);
    expect(await saveEmailAccount(form())).toEqual({ ok: true, data: account });
    expect(sendTestEmail).toHaveBeenCalledExactlyOnceWith("staff@hotel.com");
    expect(saveMailAccount).toHaveBeenCalledWith({ login: account.login, address: account.address, senderName: account.senderName, replyTo: account.address, smtpKey: fakeMail.key }, "staff-id");
  });

  it("returns saved settings after a refused test and allows retrying the test", async () => {
    const error = "Brevo did not accept that login and key. Check both and try again.";
    vi.mocked(sendTestEmail).mockRejectedValueOnce(new AppError("mail_send_failed", error));
    expect(await saveEmailAccount(form())).toEqual({ ok: true, data: { ...account, healthy: false }, testError: error });
    expect(await sendStaffTestEmail()).toEqual({ ok: true, healthy: true });
  });

  it("allows a blank password so the existing password can be kept", async () => {
    expect(await saveEmailAccount(form(""))).toMatchObject({ ok: true });
    expect(saveMailAccount).toHaveBeenCalledWith(expect.objectContaining({ smtpKey: undefined }), "staff-id");
  });

  it("rejects invalid input without saving it or returning the password", async () => {
    const data = form();
    data.set("address", "invalid");
    const result = await saveEmailAccount(data);
    expect(result).toMatchObject({ ok: false, fieldErrors: { address: expect.any(Array) } });
    expect(JSON.stringify(result)).not.toContain(fakeMail.key);
    expect(saveMailAccount).not.toHaveBeenCalled();
  });

  it("sends the test only to the authenticated staff member", async () => {
    expect(await sendStaffTestEmail()).toEqual({ ok: true, healthy: true });
    expect(sendTestEmail).toHaveBeenCalledWith("staff@hotel.com");
  });

  it("does not send before the account is configured", async () => {
    vi.mocked(getMailAccount).mockResolvedValue(null);
    expect(await sendStaffTestEmail()).toMatchObject({ ok: false });
    expect(sendTestEmail).not.toHaveBeenCalled();
  });

  it("requires staff authentication before reading or changing email settings", async () => {
    vi.mocked(requireStaff).mockRejectedValue(new Error("Unauthenticated"));
    await expect(saveEmailAccount(form())).rejects.toThrow("Unauthenticated");
    await expect(sendStaffTestEmail()).rejects.toThrow("Unauthenticated");
    expect(saveMailAccount).not.toHaveBeenCalled();
    expect(getMailAccount).not.toHaveBeenCalled();
    expect(sendTestEmail).not.toHaveBeenCalled();
  });

  it("shows safe service messages and hides unexpected failures", async () => {
    vi.mocked(saveMailAccount).mockRejectedValue(new AppError("mail_configuration", "Email setup is unavailable. Contact your administrator."));
    expect(await saveEmailAccount(form())).toEqual({ ok: false, error: "Email setup is unavailable. Contact your administrator." });
    vi.mocked(sendTestEmail).mockRejectedValue(new Error("private provider details"));
    expect(await sendStaffTestEmail()).toEqual({ ok: false, healthy: false, error: "The test email could not be sent. Try again." });
  });

  it("warns about missing setup and disables testing until saved", () => {
    const html = renderToStaticMarkup(createElement(EmailForm, { account: null, staffEmail: "staff@hotel.com" }));
    expect(html).toContain("Not set up yet: guests will not receive emails.");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send test email<\/button>/);
    expect(html).toContain("Brevo SMTP login");
    expect(html.match(/<input[^>]*name="login"[^>]*>/)?.[0]).toContain('autoComplete="off"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="new-password"');
    for (const [href, label] of [
      ["https://app.brevo.com/settings/keys/smtp", "Find your SMTP login and key in Brevo"],
    ]) {
      const link = html.match(new RegExp(`<a[^>]*>${label}</a>`))?.[0];
      expect(link).toContain(`href="${href}"`);
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer"');
    }
    expect(html).toContain("To verify your sender address, open Senders, Domains &amp; Dedicated IPs in Brevo.");
  });

  it("offers a test for a saved account and leaves the password empty", () => {
    const html = renderToStaticMarkup(createElement(EmailForm, { account, staffEmail: "staff@hotel.com" }));
    expect(html).toContain("A key is saved. Leave it blank to keep it, or re-enter it to change the sender email.");
    expect(html).toContain("staff@hotel.com");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Send test email<\/button>/);
    const password = html.match(/<input[^>]*name="smtpKey"[^>]*>/)?.[0];
    expect(password).toBeDefined();
    expect(password).not.toContain("value=");
  });

  it("shows a friendly load error and disables changes when loading fails", () => {
    const html = renderToStaticMarkup(createElement(EmailForm, {
      account: null, staffEmail: "staff@hotel.com", loadError: "Email settings could not be loaded. Please refresh the page.",
    }));
    expect(html).toContain("Email settings could not be loaded. Please refresh the page.");
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).not.toContain("Not set up yet");
  });
});

it("warns that saved credentials have not been confirmed", () => {
  const html = renderToStaticMarkup(createElement(EmailForm, { account: { ...account, healthy: false }, staffEmail: "staff@hotel.com" }));
  expect(html).toContain("Email sending has not been confirmed. Guests may not receive emails.");
});
