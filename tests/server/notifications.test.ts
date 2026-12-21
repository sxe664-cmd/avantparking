import { flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import { startFakeSlack } from "../e2e/local-stack";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { after } from "next/server";
import nodemailer from "nodemailer";
import { maxDuration, POST } from "../../app/api/cron/route";
import { DB_QUERY_BUDGET_MS, useTestProperty } from "../../lib/db";
import * as email from "../../lib/server/email";
import { getMailAccount, saveMailAccount, sendTestEmail, SMTP_SEND_TIMEOUT_MS } from "../../lib/server/mail-account";
import { runNotificationJob, scheduleNotifications } from "../../lib/server/notifications";
import type { Permit, Settings } from "../../lib/types";
import { seedOtherProperties, startDatabase } from "../db/harness";
import { smtpAccount, startFakeSmtp } from "./fake-smtp";

vi.mock("next/server", () => ({ after: vi.fn() }));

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
  const account = { login, address, senderName, hasPassword: true };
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
    .resolves.toEqual({ ...account, address: "new@example.com" });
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
