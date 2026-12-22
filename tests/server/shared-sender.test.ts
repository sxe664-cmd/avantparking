import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mailConfigured, sendAccountEmail } from "../../lib/server/mail-account";
import { settingsSchema } from "../../lib/validation";
import { hostingProblems, runtimeVars } from "../../scripts/hosting";

const { query, sendMail, createTransport, reportIncident } = vi.hoisted(() => ({
  query: vi.fn(), sendMail: vi.fn(), createTransport: vi.fn(), reportIncident: vi.fn(),
}));
vi.mock("../../lib/db", () => ({ query }));
vi.mock("../../lib/server/incidents", () => ({ reportIncident }));
vi.mock("nodemailer", () => ({ default: { createTransport } }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SMTP_LOGIN", "shared-login");
  vi.stubEnv("SMTP_KEY", "shared-key");
  vi.stubEnv("MAIL_FROM", "parking@example.com");
  vi.stubEnv("SMTP_HOST", "");
  vi.stubEnv("SMTP_PORT", "");
  query.mockResolvedValue([{ name: "First Hotel", replyTo: "desk@example.com" }]);
  createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ["guest@example.com"] });
});
afterEach(() => vi.unstubAllEnvs());
const message = { to: "guest@example.com", subject: "Parking", text: "Your permit" };

test("properties share SMTP credentials and retain their own sender identity", async () => {
  await sendAccountEmail(message);
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
    host: "smtp-relay.brevo.com", port: 465, secure: true,
    auth: { user: "shared-login", pass: "shared-key" },
  }));
  expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({
    from: { address: "parking@example.com", name: "First Hotel Parking" }, replyTo: "desk@example.com",
  }));
  query.mockResolvedValue([{ name: "Second Hotel", replyTo: null }]);
  await sendAccountEmail(message);
  expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({
    from: { address: "parking@example.com", name: "Second Hotel Parking" },
  }));
  expect(sendMail.mock.calls[1][0]).not.toHaveProperty("replyTo");
});

test.each(["SMTP_LOGIN", "SMTP_KEY", "MAIL_FROM"])("missing %s refuses delivery without an incident", async (name) => {
  vi.stubEnv(name, "");
  expect(mailConfigured()).toBe(false);
  await expect(sendAccountEmail(message)).rejects.toMatchObject({ code: "mail_not_configured" });
  expect(sendMail).not.toHaveBeenCalled();
  expect(reportIncident).not.toHaveBeenCalled();
});

test("loopback SMTP overrides still use the local transport", async () => {
  vi.stubEnv("SMTP_HOST", "localhost");
  vi.stubEnv("SMTP_PORT", "2525");
  await sendAccountEmail(message);
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
    host: "127.0.0.1", port: 2525, secure: false, ignoreTLS: true,
  }));
});

test("SMTP failures still report delivery incidents", async () => {
  sendMail.mockRejectedValue(new Error("delivery failed"));
  await expect(sendAccountEmail(message)).rejects.toMatchObject({ code: "mail_send_failed" });
  expect(reportIncident).toHaveBeenCalledWith(expect.objectContaining({ kind: "mail_delivery_failed" }));
});

test("reply-to accepts an email and clears empty or absent input", () => {
  const replyTo = settingsSchema.shape.replyTo;
  expect(replyTo.parse(" desk@example.com ")).toBe("desk@example.com");
  for (const value of ["", "  ", null, undefined]) expect(replyTo.parse(value)).toBeNull();
  expect(replyTo.safeParse("invalid").success).toBe(false);
  expect(replyTo.safeParse("desk@example.com\r\nBcc: other@example.com").success).toBe(false);
});

test.each(["SMTP_LOGIN", "SMTP_KEY", "MAIL_FROM"])("hosting requires %s", (name) => {
  expect(runtimeVars).toContain(name);
  const env = { SMTP_LOGIN: "shared-login", SMTP_KEY: "shared-key", MAIL_FROM: "parking@example.com" };
  expect(hostingProblems(env).some(problem => problem.startsWith(name))).toBe(false);
  expect(hostingProblems({ ...env, [name]: "" }).some(problem => problem.startsWith(name))).toBe(true);
});
