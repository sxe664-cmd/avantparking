import { withProperty } from "../../lib/db";
import { flushIncidents, resetIncidentLimits, reportIncident } from "../../lib/server/incidents";
import { startFakeSlack } from "../e2e/local-stack";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { after } from "next/server";
import { joinProperty } from "@/app/staff/setup/actions";
import nodemailer from "nodemailer";
import { maxDuration, POST } from "../../app/api/cron/route";
import { DB_QUERY_BUDGET_MS, useTestProperty } from "../../lib/db";
import * as email from "../../lib/server/email";
import { sendAccountEmail, SMTP_SEND_TIMEOUT_MS } from "../../lib/server/mail-account";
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
const { login, address, smtpKey } = smtpAccount;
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
  vi.stubEnv("SMTP_LOGIN", login);
  vi.stubEnv("SMTP_KEY", smtpKey);
  vi.stubEnv("MAIL_FROM", address);
  vi.stubEnv("STAFF_EMAIL_DOMAIN", undefined);
  await database.pool.query("TRUNCATE notifications,audit_events,refunds,orders,permits,staff CASCADE");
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
  await notification(kind);
  await database.pool.query("UPDATE permits SET status='cancelled',cancelled_at=now()");
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toEqual([]);
  expect(smtp.authAttempts).toEqual([]);
  expect(await currentNotification()).toMatchObject({status:"sent",last_error:"skipped: stale"});
});

test.each(["confirmation", "extension"])("delivers a queued %s for an active permit", async (kind) => {
  await notification(kind);
  await runNotificationJob(cronDeadline());
  expect(smtp.messages).toHaveLength(1);
  expect(smtp.messages[0].subject).toBe(kind === "confirmation" ? "Parking confirmed" : "Parking extended");
  expect(await currentNotification()).toMatchObject({status:"sent",last_error:null});
});

test("claims a notification only when its full delivery and finish fit the deadline", async () => {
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

test("missing shared mail configuration records a failed attempt without sending", async () => {
  vi.stubEnv("SMTP_KEY", undefined);
  await notification();
  await expect(sendAccountEmail({ to: "guest@example.com", subject: "Parking", text: "Parking confirmed." })).rejects.toMatchObject({ code: "mail_not_configured" });
  await runNotificationJob(cronDeadline());
  expect(await currentNotification()).toMatchObject({
    status: "pending", attempts: 1, sent_at: null, last_error: "Email is not configured. Contact your administrator.",
  });
  expect(smtp.authAttempts).toEqual([]);
});

test("SMTP failures retry at most five times and store a safe error", async () => {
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
  smtp.state.deliveryError = `Sender ${address} rejected for ${smtpKey}`;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(sendAccountEmail({ to: "staff@example.com", subject: "Parking", text: "Parking confirmed." })).rejects.toMatchObject({ code: "mail_send_failed" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"kind":"mail_delivery_failed"'));
    expect(JSON.stringify(log.mock.calls)).not.toContain(address);
    expect(JSON.stringify(log.mock.calls)).not.toContain(smtpKey);
  } finally {
    log.mockRestore();
  }
});

test("retries a failed notification and reuses its Message-ID after a stale claim", async () => {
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
    expect(message.from?.value).toEqual([{ address, name: "Sense28 Parking" }]);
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

test("ignores non-loopback SMTP host and port overrides", async () => {
  const localHost = process.env.SMTP_HOST;
  vi.stubEnv("SMTP_HOST", "127.0.0.1.example.com");
  const createTransport = vi.spyOn(nodemailer, "createTransport").mockImplementation(() => {
    throw new Error("Block external SMTP connections in tests");
  });
  try {
    await expect(sendAccountEmail({ to: "staff@example.com", subject: "Parking", text: "Parking confirmed." })).rejects.toMatchObject({ code: "mail_send_failed" });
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

test("cron leaves a property that is not set up alone", async () => {
  vi.stubEnv("CRON_SECRET", "secret");
  await database.ownerPool.query("INSERT INTO properties(id, slug, name, timezone) VALUES (200, 'not-set-up', 'Not Set Up', 'America/Chicago')");
  try {
    const response = await POST(new Request("http://local/api/cron", { method: "POST", headers: { authorization: "Bearer secret" } }));
    await flushIncidents();
    expect(slack.messages.filter(message => message.text.includes("scheduled_job_failed"))).toEqual([]);
    expect(response.status).toBe(200);
  } finally {
    await database.ownerPool.query("DELETE FROM incident_alert_limits WHERE property_id=200; DELETE FROM properties WHERE id=200");
  }
});

function incidentMessage(kind: string) {
  const messages = slack.messages.filter(message => message.text.includes(`*Kind:* ${kind}\n`));
  expect(messages).toHaveLength(1);
  expect(messages[0].text).toContain("Sense28");
  expect(JSON.stringify(messages)).not.toMatch(/distinctive-guest|PRIVATEPLATE|guest@example.com|ABC123/);
  return messages[0].text;
}
test("incident mail_delivery_failed contains real SMTP codes without guest data", async () => {
  smtp.state.deliveryError = "distinctive-guest@example.test PRIVATEPLATE";
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(sendAccountEmail({ to: "distinctive-guest@example.test", subject: "Parking", text: "Parking confirmed." })).rejects.toMatchObject({code:"mail_send_failed"});
    await flushIncidents();
  const text = incidentMessage("mail_delivery_failed");
    expect(text).toContain("responseCode=450");
    expect(text).toContain("command=DATA");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
  } finally { log.mockRestore(); }
});
test("incident notification_gave_up follows five real SMTP attempts", async () => {
  await notification();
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

test("property logo bytes arrive as the inline email attachment", async () => {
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


function verifiedUser(id: string, address: string, name = "New Staff") {
  getUser.mockResolvedValue({ data: { user: { id, email: address, email_confirmed_at: "2026-01-01", user_metadata: { name } } }, error: null });
}

test("joining a property excludes the joiner?s retained email case-insensitively and survives SMTP failure", async () => {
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

test("payment alerts reach the property's Slack and Brevo once per cause", async () => {
  vi.stubEnv("ALERT_EMAIL", "developer@example.test");
  try {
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

test("payment alert email works without Slack and skips missing shared mail configuration", async () => {
  vi.stubEnv("ALERT_EMAIL", "developer@example.test");
  vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", undefined);
  vi.stubEnv("SMTP_KEY", undefined);
  try {
    reportIncident({ kind: "refund_failed" });
    await flushIncidents();
    expect(smtp.messages).toHaveLength(0);
    vi.stubEnv("SMTP_KEY", smtpKey);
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

test("properties share SMTP credentials with their own From names and optional Reply-To", async () => {
  await database.ownerPool.query("UPDATE settings SET reply_to = CASE WHEN property_id=101 THEN 'desk@example.test' END WHERE property_id IN (1,101)");
  try {
    const message = { to: "guest@example.test", subject: "Parking", text: "Your permit" };
    await withProperty(101, () => sendAccountEmail(message));
    await sendAccountEmail(message);
    expect(smtp.authAttempts).toEqual([login, login]);
    expect(smtp.messages[0].from?.value).toEqual([{ address, name: "Other 101 Parking" }]);
    expect(smtp.messages[0].replyTo?.value).toEqual([{ address: "desk@example.test", name: "" }]);
    expect(smtp.messages[1].from?.value).toEqual([{ address, name: "Sense28 Parking" }]);
    expect(smtp.messages[1].replyTo).toBeUndefined();
  } finally {
    await database.ownerPool.query("UPDATE settings SET reply_to=NULL WHERE property_id IN (1,101)");
  }
});

test("guest credential and sender refusals alert Slack", async () => {
  const message = { to: "guest@example.test", subject: "Parking", text: "Your permit" };
  vi.stubEnv("SMTP_KEY", "wrong");
  await expect(sendAccountEmail(message)).rejects.toMatchObject({ code: "mail_send_failed" });
  await flushIncidents();
  incidentMessage("mail_delivery_failed");
  resetIncidentLimits();
  slack.messages.length = 0;
  await database.pool.query("TRUNCATE incident_alert_limits");
  vi.stubEnv("SMTP_KEY", smtpKey);
  smtp.state.rejectSender = true;
  await expect(sendAccountEmail(message)).rejects.toMatchObject({ code: "mail_send_failed" });
  await flushIncidents();
  incidentMessage("mail_delivery_failed");
  expect(smtp.messages).toHaveLength(0);
});
