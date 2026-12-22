import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { withProperty } from "../../lib/db";
import { flushIncidents, resetIncidentLimits, reportIncident } from "../../lib/server/incidents";
import { startFakeSlack } from "../e2e/local-stack";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { after } from "next/server";
import { saveEmailAccount, sendStaffTestEmail } from "@/app/staff/(app)/settings/mail-actions";
import { joinProperty } from "@/app/staff/setup/actions";
import nodemailer from "nodemailer";
import { maxDuration, POST } from "../../app/api/cron/route";
import { DB_QUERY_BUDGET_MS, useTestProperty } from "../../lib/db";
import * as email from "../../lib/server/email";
import { getMailAccount, saveMailAccount, sendAccountEmail, sendTestEmail, getMailAccountHealth, SMTP_SEND_TIMEOUT_MS } from "../../lib/server/mail-account";
import { runNotificationJob, scheduleNotifications } from "../../lib/server/notifications";
import type { Permit, Settings } from "../../lib/types";
import { seedOtherProperties, startDatabase } from "../db/harness";
import { smtpAccount, startFakeSmtp } from "./fake-smtp";

vi.mock("next/server", () => ({ after: vi.fn() }));
const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createAuthClient: async () => ({ auth: { getUser } }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));

const staffId = "00000000-0000-4000-8000-000000000001";
const { login, address, senderName, smtpKey } = smtpAccount;
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
let database: Awaited<ReturnType<typeof startDatabase>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
const cronDeadline = () => performance.now() + maxDuration * 1_000 - 2_000;

beforeAll(async () => {
  slack = await startFakeSlack();
  vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  database = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.pool.options.port}/postgres`); useTestProperty(1);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "synthetic-permit-signing-key");
  smtp = await startFakeSmtp();
});

afterAll(async () => {
  await slack?.stop();
  await smtp?.stop();
  await database?.stop();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  await flushIncidents();
  resetIncidentLimits();
  slack.messages.length = 0;
  await database.pool.query("TRUNCATE incident_alert_limits");
  smtp.messages.length = 0;
  smtp.authAttempts.length = 0;
  smtp.state.deliveryError = "";
  smtp.state.rejectSender = false;
  vi.stubEnv("STAFF_EMAIL_DOMAIN", undefined);
  await database.pool.query("TRUNCATE notifications,audit_events,refunds,orders,permits,staff,mail_account CASCADE");
  await seedOtherProperties(database.ownerPool);
  await database.pool.query("UPDATE settings SET notify_expiring=false,notify_expired=false");
});

async function notification(kind = "confirmation") {
  const { rows: [permit] } = await database.pool.query(`
    INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at)
    VALUES('<b>101</b>','ABC123','','','guest@example.com','hourly','active','online',now(),now()+interval '1 hour')
    RETURNING id
  `);
  await database.pool.query("INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES($1,$2,$3)",
    [permit.id, kind, `${kind}:${permit.id}:old`]);
}

async function currentNotification() {
  const { rows: [row] } = await database.pool.query("SELECT * FROM notifications");
  return row;
}

test.each(["confirmation", "extension"])("skips a queued %s after cancellation", async (kind) => {
  await saveMailAccount(smtpAccount, staffId);
  await notification(kind);
  await database.pool.query("UPDATE permits SET status='cancelled',cancelled_at=now()");
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toEqual([]);
  expect(smtp.authAttempts).toEqual([]);
  expect(await currentNotification()).toMatchObject({status:"sent",last_error:"skipped: stale"});
});

test.each(["confirmation", "extension"])("delivers a queued %s for an active permit", async (kind) => {
  await saveMailAccount(smtpAccount, staffId);
  await notification(kind);
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toHaveLength(1);
  expect(smtp.messages[0].subject).toBe(kind === "confirmation" ? "Parking confirmed" : "Parking extended");
  expect(await currentNotification()).toMatchObject({status:"sent",last_error:null});
});

test("claims a notification only when its full delivery and finish fit the deadline", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await notification();
  await notification();

  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const deliveryBudgetMs = 5 * DB_QUERY_BUDGET_MS + SMTP_SEND_TIMEOUT_MS + 2_000;
  const deadline = cronDeadline();
  const send = email.sendPermitEmail;
  const delivery = vi.spyOn(email, "sendPermitEmail").mockImplementationOnce(async (...args) => {
    await send(...args);
    clock.mockReturnValue(deadline - deliveryBudgetMs + 1);
  });
  try {
    expect(2 * DB_QUERY_BUDGET_MS + deliveryBudgetMs).toBeLessThan(deadline);
    clock.mockReturnValue(deadline - deliveryBudgetMs + 1);
    await runNotificationJob(deadline);
    expect(smtp.messages).toEqual([]);
    expect((await database.pool.query("SELECT attempts FROM notifications")).rows).toEqual([{ attempts: 0 }, { attempts: 0 }]);

    clock.mockReturnValue(deadline - DB_QUERY_BUDGET_MS - deliveryBudgetMs);
    await runNotificationJob(deadline);
  } finally {
    delivery.mockRestore();
    clock.mockRestore();
  }

  expect(smtp.messages).toHaveLength(1);
  const { rows } = await database.pool.query("SELECT status, attempts FROM notifications ORDER BY attempts DESC");
  expect(rows).toEqual([{ status: "sent", attempts: 1 }, { status: "pending", attempts: 0 }]);
});

test("settlement's best-effort job delivers at most one row", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await notification();
  await notification();

  await scheduleNotifications();
  expect(smtp.messages).toEqual([]);
  const [[task]] = vi.mocked(after).mock.calls;
  if (typeof task !== "function") throw new Error("Expected a deferred notification callback");
  await task();

  expect(smtp.messages).toHaveLength(1);
  const { rows } = await database.pool.query("SELECT status, attempts FROM notifications ORDER BY attempts DESC");
  expect(rows).toEqual([{ status: "sent", attempts: 1 }, { status: "pending", attempts: 0 }]);
});

test("missing account records a failed attempt without sending", async () => {
  await notification();
  await expect(sendTestEmail("guest@example.com")).rejects.toMatchObject({ code: "mail_not_configured" });
  await runNotificationJob(cronDeadline());
  expect(await currentNotification()).toMatchObject({
    status: "pending", attempts: 1, sent_at: null, last_error: "Set up Brevo email in Settings.",
  });
  expect(smtp.authAttempts).toEqual([]);
});

test("SMTP failures retry at most five times and store a safe error", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await notification();
  smtp.state.deliveryError = "Synthetic SMTP delivery rejection";
  for (let attempt = 0; attempt < 7; attempt++) {
    await runNotificationJob(cronDeadline());
    await database.pool.query("UPDATE notifications SET next_attempt_at=now()-interval '1 minute'");
  }
  expect(await currentNotification()).toMatchObject({
    status: "failed", attempts: 5, sent_at: null,
    last_error: "Brevo could not send the email. Check the SMTP login and key, verify the sender in Brevo, and make sure blocking unknown IPs for SMTP keys is off in Brevo Settings > Security > Authorized IPs.",
  });
  expect(smtp.authAttempts).toEqual(Array(5).fill(login));
  expect(smtp.messages).toEqual([]);
});

test("SMTP failure logs redact email addresses and never include the key", async () => {
  await saveMailAccount(smtpAccount, staffId);
  smtp.state.deliveryError = `Sender ${address} rejected for ${smtpKey}`;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(sendTestEmail("staff@example.com")).rejects.toMatchObject({ code: "mail_send_failed" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"mail_delivery_failed"'));
    expect(JSON.stringify(log.mock.calls)).not.toContain(address);
    expect(JSON.stringify(log.mock.calls)).not.toContain(smtpKey);
  } finally {
    log.mockRestore();
  }
});

test("retries a failed notification and reuses its Message-ID after a stale claim", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await notification();
  smtp.state.deliveryError = "Synthetic SMTP delivery rejection";
  await runNotificationJob(cronDeadline());
  expect(await currentNotification()).toMatchObject({ status: "pending", attempts: 1, sent_at: null });

  smtp.state.deliveryError = "";
  smtp.state.rejectSender = false;
  vi.stubEnv("STAFF_EMAIL_DOMAIN", undefined);
  await database.pool.query("UPDATE notifications SET next_attempt_at=now()");
  await runNotificationJob(cronDeadline());
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toHaveLength(1);
  expect(smtp.messages[0].messageId).toMatch(/^<[a-f0-9]{64}@avantparking>$/);

  await database.pool.query("UPDATE notifications SET status='sending',locked_at=now()-interval '11 minutes'");
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toHaveLength(2);
  expect(smtp.messages[1].messageId).toBe(smtp.messages[0].messageId);
  expect(await currentNotification()).toMatchObject({ status: "sent", attempts: 3 });
});

test("all notification kinds deliver plain text, escaped HTML and signed links over SMTP", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const permit = {
    id: staffId, plate: "<script>alert(1)</script>",
    email: "guest@example.com", endsAt: "2026-12-04T18:00:00Z",
  } as Permit;
  const settings = { propertyName: "Hotel & Spa", timezone: "America/New_York" } as Settings;
  for (const kind of ["confirmation", "extension", "expiring", "expired"] as const) {
    await email.sendPermitEmail(kind, permit, settings, 1234, `${kind}:test`);
  }
  expect(smtp.messages.map((message) => message.subject)).toEqual([
    "Parking confirmed", "Parking extended", "Your parking expires soon", "Your parking has expired",
  ]);
  expect(new Set(smtp.messages.map((message) => message.messageId)).size).toBe(4);
  for (const message of smtp.messages) {
    expect(message.from?.value).toEqual([{ address, name: senderName }]);
    expect(message.to).toMatchObject({ value: [{ address: permit.email }] });
    expect(message.html).toContain("&lt;script&gt;");
    expect(message.html).not.toContain("<script>");
    const { rows: [property] } = await database.pool.query("SELECT name FROM properties");
    expect(message.text).toContain(property.name);
    expect(message.attachments[0].filename).toBe("avantstay.png");
    expect(message.html).toContain("View your permit");
    expect(message.attachments.map((file) => file.contentType)).toEqual(["image/png"]);
    expect(message.text).toContain("$12.34");
    expect(message.text).toContain("1:00 PM EST");
    expect(message.text).toMatch(/https:\/\/parking.example\/p\/00000000-0000-4000-8000-000000000001\.[\w-]{43}/);
  }
});

test("confirmation email never shows a room or color stored on an older permit", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const permit = {
    id: staffId, plate: "ABC123", make: "Toyota", room: "QX418", color: "Crimson",
    email: "guest@example.com", endsAt: "2026-12-04T18:00:00Z",
  } as unknown as Permit;
  const settings = { propertyName: "Hotel & Spa", timezone: "America/New_York" } as Settings;
  await email.sendPermitEmail("confirmation", permit, settings, 1234, "confirmation:older-permit");

  expect(smtp.messages).toHaveLength(1);
  const [message] = smtp.messages;
  expect(message.text).toContain("Plate: ABC123");
  expect(message.html).toMatch(/>Plate<[^]*>ABC123</);
  for (const body of [message.text, message.html]) {
    expect(body).toContain("$12.34");
    expect(body).not.toMatch(/Room|QX418|Color:|Crimson|null/);
  }
});

test("stores encrypted credentials, keeps them on a blank save and authenticates with the decrypted password", async () => {
  expect(await getMailAccount()).toBeNull();
  await expect(saveMailAccount({ login, address, senderName }, staffId))
    .rejects.toMatchObject({ code: "mail_password_required" });
  const account = { login, address, senderName, replyTo: address, hasPassword: true, healthy: false };
  expect(await saveMailAccount(smtpAccount, staffId)).toEqual(account);
  expect(await getMailAccount()).toEqual(account);
  const stored = await database.pool.query("SELECT password_ciphertext, updated_by FROM mail_account");
  expect(stored.rows[0].password_ciphertext).not.toContain(smtpKey);
  expect(stored.rows[0].updated_by).toBe(staffId);

  await expect(saveMailAccount({ login, address: "new@example.com", senderName, smtpKey: "" }, staffId))
    .rejects.toMatchObject({ code: "mail_password_required" });
  await expect(saveMailAccount({ login, address, senderName: "Front Desk", smtpKey: " " }, staffId))
    .resolves.toEqual({ ...account, senderName: "Front Desk" });
  expect((await database.pool.query("SELECT password_ciphertext FROM mail_account")).rows[0].password_ciphertext)
    .toBe(stored.rows[0].password_ciphertext);
  await sendTestEmail("staff@example.com");
  expect(smtp.authAttempts).toEqual([login]);
  expect(smtp.messages[0]).toMatchObject({
    from: { value: [{ address, name: "Front Desk" }] },
    replyTo: { value: [{ address, name: "" }] },
    to: { value: [{ address: "staff@example.com" }] },
    subject: "Avant Parking test email",
  });
  await expect(saveMailAccount({ ...smtpAccount, address: "new@example.com" }, staffId))
    .resolves.toEqual({ ...account, address: "new@example.com", replyTo: "new@example.com" });
  await expect(getMailAccount()).resolves.toMatchObject({ address: "new@example.com" });
});

test("rejects tampered ciphertext before opening SMTP and fails closed without an encryption key", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const { rows: [account] } = await database.pool.query("SELECT password_ciphertext FROM mail_account");
  const ciphertext = Buffer.from(account.password_ciphertext, "base64");
  ciphertext[28] ^= 1;
  await database.pool.query("UPDATE mail_account SET password_ciphertext=$1", [ciphertext.toString("base64")]);
  await expect(sendTestEmail("staff@example.com")).rejects.toMatchObject({ code: "configuration_error" });
  expect(smtp.authAttempts).toEqual([]);

  const secret = process.env.MAIL_SECRET_KEY;
  vi.stubEnv("MAIL_SECRET_KEY", "too-short");
  try {
    await expect(saveMailAccount(smtpAccount, staffId)).rejects.toMatchObject({ code: "configuration_error" });
  } finally {
    vi.stubEnv("MAIL_SECRET_KEY", secret);
  }
});

test("ignores non-loopback SMTP host and port overrides", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const localHost = process.env.SMTP_HOST;
  vi.stubEnv("SMTP_HOST", "127.0.0.1.example.com");
  const createTransport = vi.spyOn(nodemailer, "createTransport").mockImplementation(() => {
    throw new Error("Block external SMTP connections in tests");
  });
  try {
    await expect(sendTestEmail("staff@example.com")).rejects.toMatchObject({ code: "mail_send_failed" });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: "smtp-relay.brevo.com", port: 465, secure: true, ignoreTLS: false,
    }));
  } finally {
    createTransport.mockRestore();
    vi.stubEnv("SMTP_HOST", localHost);
  }
});

test("both stale reminder types are marked skipped without sending", async () => {
  await notification("expiring");
  await notification("expired");
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toEqual([]);
  expect((await database.pool.query(
    "SELECT count(*)::int n FROM notifications WHERE status='sent' AND last_error='skipped: stale'",
  )).rows[0].n).toBe(2);
});

test("cron rejects absent secret, missing bearer, and wrong bearer", async () => {
  vi.stubEnv("CRON_SECRET", undefined);
  const request = (headers?: HeadersInit) => new Request("http://local/api/cron", { method: "POST", headers });
  expect((await POST(request())).status).toBe(401);
  vi.stubEnv("CRON_SECRET", "secret");
  expect((await POST(request())).status).toBe(401);
  expect((await POST(request({ authorization: "Bearer wrong" }))).status).toBe(401);
  expect((await POST(request({ authorization: "Bearer secret" }))).status).toBe(200);
});

function incidentMessage(kind: string) {
  const messages = slack.messages.filter(message => message.text.includes(`*Kind:* ${kind}\n`));
  expect(messages).toHaveLength(1);
  expect(messages[0].text).toContain("Sense28");
  expect(JSON.stringify(messages)).not.toMatch(/distinctive-guest|PRIVATEPLATE|guest@example.com|ABC123/);
  return messages[0].text;
}
test("incident mail_delivery_failed contains real SMTP codes without guest data", async () => {
  await saveMailAccount(smtpAccount, staffId);
  smtp.state.deliveryError = "distinctive-guest@example.test PRIVATEPLATE";
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(sendTestEmail("distinctive-guest@example.test")).rejects.toMatchObject({code:"mail_send_failed"});
    await flushIncidents();
  const text = incidentMessage("mail_delivery_failed");
    expect(text).toContain("responseCode=450");
    expect(text).toContain("command=DATA");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
  } finally { log.mockRestore(); }
});
test("incident notification_gave_up follows five real SMTP attempts", async () => {
  await saveMailAccount(smtpAccount, staffId); await notification();
  smtp.state.deliveryError = "distinctive-guest@example.test PRIVATEPLATE";
  for (let i=0;i<5;i++) {
    await runNotificationJob(cronDeadline());
    await database.pool.query("UPDATE notifications SET next_attempt_at=now()-interval '1 minute'");
  }
  const job = await currentNotification();
  expect(job.attempts).toBe(5);
  const text = incidentMessage("notification_gave_up");
  expect(text).toContain(job.id); expect(text).toContain(job.permit_id);
  expect(text).toContain("appCode=mail_send_failed");
  // The SMTP cause travels on the delivery alert raised where the send failed.
  const delivery = incidentMessage("mail_delivery_failed");
  expect(delivery).toContain("responseCode=450");
  expect(delivery).toContain("command=DATA");
});
test("incident mail_account_unreadable follows corrupt saved key", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await database.pool.query("UPDATE mail_account SET password_ciphertext='corrupt'");
  await expect(sendTestEmail("distinctive-guest@example.test")).rejects.toThrow();
  await flushIncidents();
  incidentMessage("mail_account_unreadable");
});


test("property logo bytes arrive as the inline email attachment", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const { rows: [original] } = await database.pool.query("SELECT name, logo, logo_type FROM properties");
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  try {
    await database.pool.query("UPDATE properties SET name=$1,logo=$2,logo_type='image/jpeg'", ["Hotel & Spa", bytes]);
    await email.sendPermitEmail("confirmation", {
      id: staffId, plate: "ABC", email: "guest@example.com", endsAt: "2026-12-04T18:00:00Z",
    } as Permit, { timezone: "UTC" } as Settings, 0, "confirmation:property-logo");
    const [message] = smtp.messages;
    expect(message.html).toContain('alt="Hotel &amp; Spa"');
    expect(message.text).toContain("Hotel & Spa");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]).toMatchObject({ contentType: "image/jpeg", contentId: "<logo>", content: bytes });
    expect(message.attachments[0].filename).toMatch(/\.jpg$/);
  } finally {
    await database.pool.query("UPDATE properties SET name=$1,logo=$2,logo_type=$3", [original.name, original.logo, original.logo_type]);
  }
});


test("properties use distinct SMTP accounts, defaults and reply-to without sharing delivery health", async () => {
  const second = { ...smtpAccount, login: `second-${login}`, smtpKey: `${smtpKey}-second`, address: "second@example.test", senderName: undefined, replyTo: "desk@example.test" };
  smtp.accounts.set(second.login, second.smtpKey);
  await saveMailAccount(smtpAccount, staffId);
  await withProperty(101, async () => {
    const account = await saveMailAccount(second, staffId);
    const { rows: [property] } = await database.ownerPool.query("SELECT name FROM properties WHERE id=101");
    expect(account.senderName).toBe(`${property.name} Parking`);
    await email.sendPermitEmail("confirmation", {
      id: staffId, plate: "SECOND", email: "second-guest@example.test", endsAt: "2026-12-04T18:00:00Z",
    } as Permit, { timezone: "UTC" } as Settings, 300, "confirmation:second");
  });
  await email.sendPermitEmail("confirmation", {
    id: staffId, plate: "FIRST", email: "first-guest@example.test", endsAt: "2026-12-04T18:00:00Z",
  } as Permit, { timezone: "UTC" } as Settings, 300, "confirmation:first");
  expect(smtp.authAttempts).toEqual([second.login, login]);
  expect(smtp.messages[0].from?.value[0].address).toBe(second.address);
  expect(smtp.messages[0].replyTo?.value[0].address).toBe(second.replyTo);
  expect(smtp.messages[0].from?.value[0].name).toBe("Other 101 Parking");
  expect(smtp.messages[1].from?.value[0].address).toBe(address);
  expect(smtp.messages[1].replyTo?.value[0].address).toBe(address);
  expect(smtp.messages[0].text).toContain("SECOND");
  expect(smtp.messages[1].text).toContain("FIRST");
  await withProperty(102, async () => {
    expect(await getMailAccountHealth()).toBe(false);
    await expect(sendTestEmail("nobody@example.test")).rejects.toMatchObject({ code: "mail_not_configured" });
  });
  expect(smtp.messages).toHaveLength(2);
  smtp.accounts.delete(second.login);
  await withProperty(101, async () => {
    await expect(sendAccountEmail({ to: "second-guest@example.test", subject: "Parking", text: "Parking confirmed." })).rejects.toThrow("Brevo did not accept that login and key. Check both and try again.");
    expect(await getMailAccountHealth()).toBe(false);
  });
  expect(await getMailAccountHealth()).toBe(true);
  await flushIncidents();
  expect(slack.messages.some(message => message.text.includes("Other 101") && message.text.includes("mail_delivery_failed"))).toBe(true);
});

test("legacy address-bound keys send and become property-bound on rotation", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(process.env.MAIL_SECRET_KEY!).digest(), iv);
  cipher.setAAD(Buffer.from(address));
  const bytes = Buffer.concat([cipher.update(smtpKey), cipher.final()]);
  const legacy = Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  await database.pool.query("UPDATE mail_account SET password_ciphertext=$1", [legacy]);
  await sendTestEmail("staff@example.test");
  expect(smtp.messages).toHaveLength(1);
  await saveMailAccount({ login, address, senderName }, staffId);
  expect((await database.pool.query("SELECT password_ciphertext FROM mail_account")).rows[0].password_ciphertext).toBe(legacy);
  await saveMailAccount(smtpAccount, staffId);
  const { rows: [saved] } = await database.pool.query("SELECT password_ciphertext FROM mail_account");
  expect(saved.password_ciphertext).toMatch(/^v2:/);
  await withProperty(101, async () => {
    await saveMailAccount(smtpAccount, staffId);
    await database.ownerPool.query("UPDATE mail_account SET password_ciphertext=$1 WHERE property_id=101", [saved.password_ciphertext]);
    await expect(sendTestEmail("other@example.test")).rejects.toMatchObject({ code: "configuration_error" });
    expect(await getMailAccountHealth()).toBe(false);
  });
  expect(smtp.authAttempts).toEqual([login]);
});

function verifiedUser(id: string, address: string, name = "New Staff") {
  getUser.mockResolvedValue({ data: { user: { id, email: address, email_confirmed_at: "2026-01-01", user_metadata: { name } } }, error: null });
}

test("saving email settings sends a real test email, supports defaults and reports Brevo failures", async () => {
  await database.ownerPool.query("INSERT INTO staff(user_id,email,property_id) VALUES ($1,$2,1)", [staffId, "staff@example.test"]);
  verifiedUser(staffId, "staff@example.test");
  const form = new FormData();
  form.set("login", login);
  form.set("address", address);
  form.set("smtpKey", smtpKey);
  expect(await saveEmailAccount(form)).toMatchObject({ ok: true, data: { senderName: "Sense28 Parking", replyTo: address, healthy: true } });
  expect(smtp.messages).toHaveLength(1);
  expect(smtp.messages[0].to).toMatchObject({ value: [{ address: "staff@example.test" }] });
  expect(smtp.messages[0].subject).toBe("Avant Parking test email");
  form.set("senderName", "Front Desk");
  form.set("replyTo", "desk@example.test");
  expect(await saveEmailAccount(form)).toMatchObject({ ok: true });
  expect(smtp.messages[1].from?.value[0].name).toBe("Front Desk");
  expect(smtp.messages[1].replyTo?.value[0].address).toBe("desk@example.test");
  smtp.state.rejectSender = true;
  expect(await saveEmailAccount(form)).toMatchObject({ ok: true, data: { hasPassword: true, healthy: false }, testError: "Brevo does not allow sending from that address yet. Verify it in Brevo." });
  expect(await getMailAccountHealth()).toBe(false);
  smtp.state.rejectSender = false;
  form.set("smtpKey", "wrong");
  expect(await saveEmailAccount(form)).toMatchObject({ ok: true, data: { hasPassword: true, healthy: false }, testError: "Brevo did not accept that login and key. Check both and try again." });
  expect(smtp.messages).toHaveLength(2);
  form.set("smtpKey", smtpKey);
  expect(await saveEmailAccount(form)).toMatchObject({ ok: true });
  expect(await getMailAccountHealth()).toBe(true);
});

test("joining a property excludes the joiner?s retained email case-insensitively and survives SMTP failure", async () => {
  await withProperty(101, () => saveMailAccount(smtpAccount, staffId));
  await database.ownerPool.query(`INSERT INTO staff(user_id,email,property_id) VALUES
    ('00000000-0000-4000-8000-000000000011','first@example.test',101),
    ('00000000-0000-4000-8000-000000000012','second@example.test',101),
    ('00000000-0000-4000-8000-000000000013','outside@example.test',1),
    ('00000000-0000-4000-8000-000000000016','JOINER@example.test',101)`);
  const form = new FormData();
  form.set("propertyId", "101");
  verifiedUser("00000000-0000-4000-8000-000000000014", "joiner@example.test");
  await expect(joinProperty("", form)).rejects.toThrow("/staff/setup");
  expect(smtp.messages.map(message => (Array.isArray(message.to) ? message.to[0] : message.to)?.value[0].address).sort())
    .toEqual(["first@example.test", "second@example.test"]);
  for (const message of smtp.messages) {
    expect(message.text).toContain("joiner@example.test");
    expect(message.subject).toContain("New Staff joined Other 101");
  }
  smtp.state.deliveryError = "Mail unavailable";
  verifiedUser("00000000-0000-4000-8000-000000000015", "another@example.test");
  await expect(joinProperty("", form)).rejects.toThrow("/staff/setup");
  expect((await database.ownerPool.query("SELECT property_id FROM staff WHERE email='another@example.test'")).rows).toEqual([{ property_id: 101 }]);
  expect(smtp.messages).toHaveLength(2);
});

test("staff credential and sender refusals never page Slack, but SMTP outages page once", async () => {
  await database.ownerPool.query("INSERT INTO staff(user_id,email,property_id) VALUES ($1,$2,1)", [staffId, "staff@example.test"]);
  verifiedUser(staffId, "staff@example.test");
  const form = new FormData();
  form.set("login", login);
  form.set("address", address);
  form.set("smtpKey", "wrong");
  await saveEmailAccount(form);
  expect(await sendStaffTestEmail()).toMatchObject({ ok: false, error: "Brevo did not accept that login and key. Check both and try again." });
  form.set("smtpKey", smtpKey);
  smtp.state.rejectSender = true;
  await saveEmailAccount(form);
  expect(await sendStaffTestEmail()).toMatchObject({ ok: false, error: "Brevo does not allow sending from that address yet. Verify it in Brevo." });
  await flushIncidents();
  expect(slack.messages).toEqual([]);
  expect(await getMailAccountHealth()).toBe(false);
  smtp.state.rejectSender = false;
  const transport = vi.spyOn(nodemailer, "createTransport").mockImplementationOnce(() => {
    throw Object.assign(new Error("Connection refused"), { code: "ECONNECTION" });
  });
  try {
    expect(await saveEmailAccount(form)).toMatchObject({ ok: true, testError: expect.any(String) });
    await flushIncidents();
    expect(slack.messages).toHaveLength(1);
    incidentMessage("mail_delivery_failed");
  } finally {
    transport.mockRestore();
  }
});

test("staff missing key is a field refusal without Slack, but a bad guest key alerts", async () => {
  await database.ownerPool.query("INSERT INTO staff(user_id,email,property_id) VALUES ($1,$2,1)", [staffId, "staff@example.test"]);
  verifiedUser(staffId, "staff@example.test");
  const form = new FormData();
  form.set("login", login);
  form.set("address", address);
  expect(await saveEmailAccount(form)).toMatchObject({
    ok: false, fieldErrors: { smtpKey: ["Enter the Brevo SMTP key to set up email or change the sender email."] },
  });
  await flushIncidents();
  expect(slack.messages).toEqual([]);
  form.set("smtpKey", "wrong");
  await saveEmailAccount(form);
  await expect(sendAccountEmail({ to: "guest@example.test", subject: "Parking", text: "Parking confirmed." })).rejects.toMatchObject({ code: "mail_send_failed" });
  await flushIncidents();
  incidentMessage("mail_delivery_failed");
});

test("new and changed credentials remain unhealthy until a send succeeds", async () => {
  await saveMailAccount(smtpAccount, staffId);
  expect(await getMailAccountHealth()).toBe(false);
  await sendTestEmail("staff@example.test");
  expect(await getMailAccountHealth()).toBe(true);
  await saveMailAccount({ login, address, senderName }, staffId);
  expect(await getMailAccountHealth()).toBe(true);
  await saveMailAccount({ login: "changed-login", address, senderName }, staffId);
  expect(await getMailAccountHealth()).toBe(false);
  await saveMailAccount(smtpAccount, staffId);
  expect(await getMailAccountHealth()).toBe(false);
  await sendTestEmail("staff@example.test");
  expect(await getMailAccountHealth()).toBe(true);
  await saveMailAccount({ ...smtpAccount, smtpKey: "wrong" }, staffId);
  expect(await getMailAccountHealth()).toBe(false);
});

test("a blank-key save preserves a key rotated concurrently", async () => {
  await saveMailAccount(smtpAccount, staffId);
  const rotated = "rotated-test-key";
  // Obtain a valid ciphertext for the rotated key, then restore the old key before the race.
  await saveMailAccount({ ...smtpAccount, smtpKey: rotated }, staffId);
  const { rows: [newKey] } = await database.pool.query("SELECT password_ciphertext FROM mail_account");
  await saveMailAccount(smtpAccount, staffId);
  const locker = await database.ownerPool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await locker.query("BEGIN");
    await locker.query("UPDATE mail_account SET password_ciphertext=$1 WHERE property_id=1", [newKey.password_ciphertext]);
    pending = saveMailAccount({ login, address, senderName: "Front Desk" }, staffId);
    // The competing write must be waiting on the rotation before it commits.
    await vi.waitFor(async () => {
      const { rows } = await database.ownerPool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%mail_account%'");
      expect(rows.length).toBeGreaterThan(0);
    }, { timeout: 2000, interval: 20 });
    await locker.query("COMMIT");
    await pending;
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
    await pending?.catch(() => {});
  }
  smtp.accounts.set(login, rotated);
  try {
    await sendTestEmail("staff@example.test");
    expect(smtp.messages[0].from?.value[0].name).toBe("Front Desk");
  } finally {
    smtp.accounts.set(login, smtpKey);
  }
});

test("a guest email accepted by SMTP is marked sent even when its health write fails", async () => {
  await saveMailAccount(smtpAccount, staffId);
  await sendTestEmail("staff@example.test");
  smtp.messages.length = 0;
  await notification();
  await database.ownerPool.query(`CREATE FUNCTION reject_mail_health() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.delivery_failed_at IS NULL THEN RAISE EXCEPTION 'synthetic health write failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_mail_health BEFORE UPDATE OF delivery_failed_at ON mail_account FOR EACH ROW EXECUTE FUNCTION reject_mail_health();`);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runNotificationJob(cronDeadline());
    expect(await currentNotification()).toMatchObject({ status: "sent", last_error: null });
    expect(await getMailAccountHealth()).toBe(true);
    await runNotificationJob(cronDeadline());
    expect(smtp.messages).toHaveLength(1);
    await flushIncidents();
    expect(slack.messages.some(message => message.text.includes("mail_delivery_failed"))).toBe(false);
    expect(warn).toHaveBeenCalledWith("Could not update email delivery health for property", 1);
  } finally {
    warn.mockRestore();
    await database.ownerPool.query("DROP TRIGGER reject_mail_health ON mail_account; DROP FUNCTION reject_mail_health()");
  }
});

test("payment alerts reach the property's Slack and Brevo once per cause", async () => {
  vi.stubEnv("ALERT_EMAIL", "developer@example.test");
  try {
    await saveMailAccount(smtpAccount, staffId);
    const { rows: [property] } = await database.pool.query("SELECT name FROM properties");
    const kinds = ["payment_settlement_failed", "stripe_webhook_failed", "refund_failed", "stripe_account_restricted", "checkout_missing"] as const;
    for (const kind of kinds) {
      const incident = { kind, error: new Error("private-guest@example.test PRIVATEPLATE 4242424242424242") };
      reportIncident(incident);
      await flushIncidents();
      reportIncident(incident);
      await flushIncidents();
    }
    reportIncident({ kind: "scheduled_job_failed" });
    await flushIncidents();
    expect(smtp.messages).toHaveLength(kinds.length);
    for (const kind of kinds) {
      const messages = smtp.messages.filter(message => message.subject?.includes(kind));
      expect(messages).toHaveLength(1);
      expect(messages[0].text).toContain(property.name);
      expect(messages[0].text).toContain(kind);
      expect(JSON.stringify(messages[0])).not.toMatch(/private-guest|PRIVATEPLATE|4242424242424242/);
      expect(slack.messages.filter(message => message.text.includes(kind))).toHaveLength(1);
    }
  } finally { vi.stubEnv("ALERT_EMAIL", undefined); }
});

test("payment alert email works without Slack and skips an absent Brevo account", async () => {
  vi.stubEnv("ALERT_EMAIL", "developer@example.test");
  vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", undefined);
  try {
    reportIncident({ kind: "refund_failed" });
    await flushIncidents();
    expect(smtp.messages).toHaveLength(0);
    await saveMailAccount(smtpAccount, staffId);
    reportIncident({ kind: "checkout_missing" });
    await flushIncidents();
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0].text).toContain("checkout_missing");
  } finally {
    vi.stubEnv("ALERT_EMAIL", undefined);
    vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  }
});

test.each(["", "Use the north gate. <script>alert('x')</script> & turn left."])("confirmation directions are optional escaped text: %s", async directions => {
  await saveMailAccount(smtpAccount, staffId);
  await database.pool.query("UPDATE settings SET lot_directions=$1", [directions]);
  await notification();
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toHaveLength(1);
  const message = smtp.messages[0];
  if (directions) {
    expect(message.text).toContain("Directions to the lot: " + directions);
    expect(message.html).toContain("Directions to the lot");
    expect(message.html).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; turn left.");
    expect(message.html).not.toContain("<script>");
  } else {
    expect(message.text).not.toContain("Directions to the lot");
    expect(message.html).not.toContain("Directions to the lot");
  }
});
