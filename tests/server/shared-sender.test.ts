import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mailConfigured, sendAccountEmail } from "../../lib/server/mail-account";
import { withProperty } from "../../lib/db";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import { hostingProblems, runtimeVars } from "../../scripts/hosting";

const { sendMail, createTransport, reportIncident } = vi.hoisted(() => ({
  sendMail: vi.fn(), createTransport: vi.fn(), reportIncident: vi.fn(),
}));
vi.mock("../../lib/server/incidents", () => ({ reportIncident }));
vi.mock("nodemailer", () => ({ default: { createTransport } }));

let db: ReturnType<typeof startDatabase>;
beforeEach(() => {
  vi.clearAllMocks();
  db = startDatabase();
  const sql = openSql(db.file);
  sql.query("UPDATE main.properties SET name=CASE id WHEN 1 THEN 'First Hotel' ELSE 'Second Hotel' END WHERE id IN (1,101)");
  sql.close();
  vi.stubEnv("SMTP_LOGIN", "shared-login");
  vi.stubEnv("SMTP_KEY", "shared-key");
  vi.stubEnv("MAIL_FROM", "parking@example.com");
  vi.stubEnv("SMTP_HOST", "");
  vi.stubEnv("SMTP_PORT", "");
  createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ["guest@example.com"] });
});
afterEach(() => { vi.unstubAllEnvs(); db.stop(); });
const send = (propertyId = 1) => withProperty(propertyId, () => sendAccountEmail(message));
const message = { to: "guest@example.com", subject: "Parking", text: "Your permit" };

test("properties share SMTP credentials and retain their own sender identity", async () => {
  await send();
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
    host: "smtp-relay.brevo.com", port: 465, secure: true,
    auth: { user: "shared-login", pass: "shared-key" },
  }));
  expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({
    from: { address: "parking@example.com", name: "First Hotel Parking" },
  }));
  await send(101);
  expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({
    from: { address: "parking@example.com", name: "Second Hotel Parking" },
  }));
  expect(sendMail.mock.calls[1][0]).not.toHaveProperty("replyTo");
});

test.each(["SMTP_LOGIN", "SMTP_KEY", "MAIL_FROM"])("missing %s refuses delivery without an incident", async (name) => {
  vi.stubEnv(name, "");
  expect(mailConfigured()).toBe(false);
  await expect(send()).rejects.toMatchObject({ code: "mail_not_configured" });
  expect(sendMail).not.toHaveBeenCalled();
  expect(reportIncident).not.toHaveBeenCalled();
});

test("loopback SMTP overrides still use the local transport", async () => {
  vi.stubEnv("SMTP_HOST", "localhost");
  vi.stubEnv("SMTP_PORT", "2525");
  await send();
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
    host: "127.0.0.1", port: 2525, secure: false, ignoreTLS: true,
  }));
});

test("SMTP failures still report delivery incidents", async () => {
  sendMail.mockRejectedValue(new Error("delivery failed"));
  await expect(send()).rejects.toMatchObject({ code: "mail_send_failed" });
  expect(reportIncident).toHaveBeenCalledWith(expect.objectContaining({ kind: "mail_delivery_failed" }));
});


test.each(["SMTP_LOGIN", "SMTP_KEY", "MAIL_FROM"])("hosting requires %s", (name) => {
  expect(runtimeVars).toContain(name);
  const env = { SMTP_LOGIN: "shared-login", SMTP_KEY: "shared-key", MAIL_FROM: "parking@example.com" };
  expect(hostingProblems(env).some(problem => problem.startsWith(name))).toBe(false);
  expect(hostingProblems({ ...env, [name]: "" }).some(problem => problem.startsWith(name))).toBe(true);
});
