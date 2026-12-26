import "server-only";
import { randomBytes } from "node:crypto";
import { sourceLocation } from "./source-location";
import { mailConfigured } from "./mail-account";
import { currentPropertyId, unscopedQuery, withProperty } from "../db";
import { AppError } from "./errors";

export const definitions = {
  stripe_account_restricted: { severity: "error", title: "Stripe account charges disabled",
    meaning: "Stripe stopped accepting payments for this property so guests cannot pay.",
    action: "Check the account requirements in the Stripe dashboard.", money: true },
  guest_checkout_failed: { severity: "error", title: "Guest checkout request failed",
    meaning: "A guest got an error page when starting to pay. This request took no money.",
    action: "If it repeats, open the property's guest page and try a booking yourself.", money: false },
  payment_settlement_failed: { severity: "error", title: "Payment return settlement failed",
    meaning: "A guest returned from payment but the app could not confirm parking and they may have been charged.",
    action: "Check the Stripe dashboard payment and the permit before asking the guest to pay again.", money: true },
  stripe_webhook_failed: { severity: "error", title: "Stripe webhook processing failed",
    meaning: "The app could not process a Stripe update so a payment or refund may not be reflected in parking records.",
    action: "Stripe retries for up to 3 days. If it repeats, check the webhook's failed deliveries in the Stripe dashboard.", money: true },
  refund_failed: { severity: "error", title: "Stripe refund failed",
    meaning: "A guest refund failed or was cancelled and the money may still be owed.",
    action: "Check the refund status in the Stripe dashboard before retrying the refund.", money: true },
  scheduled_job_missed: { severity: "error", title: "Parking scheduled job did not run",
    meaning: "The scheduled parking job has not finished recently, so guests may be waiting for payment confirmation, refunds or emails.",
    action: "Check the Supabase Cron run history for the job that calls /api/cron.", money: false },
  scheduled_job_failed: { severity: "error", title: "Parking scheduled job failed",
    meaning: "Part of the scheduled parking job failed, which may delay a guest payment update, refund or email.",
    action: "Check the server logs for the failed /api/cron task using the alert reference.", money: false },
  staff_mutation_failed: { severity: "error", title: "Staff change failed",
    meaning: "A staff request failed and the permit, refund or staff access change may be incomplete.",
    action: "Check the permit or staff access from the staff dashboard before repeating the request.", money: false },
  settings_save_failed: { severity: "error", title: "Settings could not be saved",
    meaning: "A property settings change or a follow up step for the Stripe connection failed.",
    action: "Check the saved values on the Settings screen before trying again.", money: false },
  database_connection_failed: { severity: "error", title: "Idle database connection failed",
    meaning: "An idle database connection failed and parking requests may be affected if the outage continues.",
    action: "Check database availability and the server logs before retrying failed requests.", money: false },
  checkout_expiry_failed: { severity: "warning", title: "Stripe checkout could not be expired",
    meaning: "The app could not close a checkout so a guest may still be able to pay through an old page.",
    action: "Check the checkout status in the Stripe dashboard before asking the guest to pay again.", money: false },
  checkout_missing: { severity: "warning", title: "Stripe does not know checkout",
    meaning: "The saved Stripe key cannot find a checkout so the app cannot confirm whether the guest paid.",
    action: "Check which Stripe account and mode are connected on the Settings screen.", money: true },
  mail_delivery_failed: { severity: "error", title: "Brevo could not send email",
    meaning: "Brevo could not send an email so its recipient may not have received it.",
    action: "Check the sender and recent delivery activity in the Brevo dashboard.", money: false },
  notification_job_failed: { severity: "error", title: "Notification job failed",
    meaning: "The guest notification job failed so parking emails may be delayed.",
    action: "Check the server logs for the notification job using the alert reference.", money: false },
  notification_gave_up: { severity: "error", title: "Notification exhausted delivery attempts",
    meaning: "A guest parking email failed its final delivery attempt and will not retry automatically.",
    action: "Check the permit and email delivery status in Brevo before contacting the guest.", money: false },
  unexpected_request_error: { severity: "error", title: "Unexpected server request error",
    meaning: "An unexpected server failure interrupted a request and the requested operation may not have finished.",
    action: "Check the server logs using this reference before repeating the operation.", money: false },
} as const satisfies Record<string, { severity: "error" | "warning"; title: string; meaning: string; action: string; money: boolean }>;
export type Kind = keyof typeof definitions;
export type Job = "checkout" | "refund" | "notification" | "recent_refund" | "stripe_account";

type Context = { error?: unknown; job?: Job; orderId?: string; refundId?: string; permitId?: string;
  stripeSessionId?: string; stripeRefundId?: string; paymentIntentId?: string; notificationId?: string };
export type Incident = { [K in Kind]: Context & { kind: K } }[Kind];

// Alerts carry only values from these fixed lists or bounded numbers. A shape check is not enough:
// any string that passes one can still hold a plate or an email.
const ERROR_CLASSES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "AppError",
  "DatabaseError", "StripeError", "StripeCardError", "StripeInvalidRequestError", "StripeAPIError", "StripeAuthenticationError",
  "StripePermissionError", "StripeRateLimitError", "StripeConnectionError", "StripeIdempotencyError",
  "StripeSignatureVerificationError"]);
const STRIPE_CODES = new Set(["resource_missing", "api_key_expired", "secret_key_required", "rate_limit",
  "idempotency_key_in_use", "charge_already_refunded", "parameter_invalid_empty", "parameter_missing", "url_invalid"]);
const SQLSTATE_CLASSES = new Set(["08", "22", "23", "25", "28", "40", "42", "53", "54", "55", "57", "58", "P0", "XX"]);
// Every literal AppError code in app/ and lib/; tests/server/incident-regressions.test.ts keeps this list complete.
export const APP_ERROR_CODES = new Set(["checkout_pending", "checkout_replaced", "checkout_unavailable", "configuration_error",
  "conflict", "invalid_extension", "invalid_input", "invalid_quote", "invalid_registration", "invalid_settings",
  "mail_not_configured", "mail_password_required", "mail_send_failed", "not_extendable", "not_found", "payment_unavailable",
  "payment_unpaid", "property_not_found", "refund_failed", "refund_pending"]);
const SMTP_COMMANDS =new Set(["CONN", "EHLO", "HELO", "AUTH PLAIN", "AUTH LOGIN", "MAIL FROM", "RCPT TO", "DATA", "API"]);
const JOBS = new Set<string>(["checkout", "refund", "notification", "recent_refund", "stripe_account"]);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const STRIPE_ID = /^(cs_(test_|live_)?|pi_|re_)[A-Za-z0-9]{20,}$/;

function read(source: object, key: string): unknown {
  try { return (source as Record<string, unknown>)[key]; } catch { return undefined; }
}
const bounded = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

function errorContext(error: unknown) {
  const codes: Record<string, string | number> = {};
  if (!(error instanceof Error)) return { errorClass: "none", codes };
  const name = read(read(error, "constructor") ?? {}, "name");
  const errorClass = typeof name === "string" && ERROR_CLASSES.has(name) ? name : "Error";
  const code = read(error, "code");
  if (typeof code === "string" && STRIPE_CODES.has(code)) codes.code = code;
  if (typeof code === "string" && name === "DatabaseError" && SQLSTATE_CLASSES.has(code.slice(0, 2))) codes.sqlstateClass = code.slice(0, 2);
  if (error instanceof AppError && typeof code === "string" && APP_ERROR_CODES.has(code)) codes.appCode = code;
  const statusCode = bounded(read(error, "statusCode"), 100, 599);
  if (statusCode) codes.statusCode = statusCode;
  const responseCode = bounded(read(error, "responseCode"), 200, 599);
  if (responseCode) codes.responseCode = responseCode;
  const command = read(error, "command");
  if (typeof command === "string" && SMTP_COMMANDS.has(command)) codes.command = command;
  return { errorClass, codes };
}
const mrkdwn = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const stripeAccounts = new Map<number, { stripeAccountId: string; livemode: boolean; expires: number }>();
const propertyNames = new Map<number, { name: string; expires: number }>();
const fallbackLimits = new Map<string, number>();
const activeDeliveries = new Set<string>();
const pendingDeliveries = new Set<Promise<void>>();
const unconfirmedRefundAlerts = new Set<string>();
const WINDOW_MS = 30 * 60_000;

export function resetIncidentLimits(): void { fallbackLimits.clear(); }
// Test-only drain; request paths never wait for alert delivery.
export async function flushIncidents(): Promise<void> {
  while (pendingDeliveries.size) await Promise.all([...pendingDeliveries]);
}

// shortcut: delivery is a detached promise, which assumes a long-lived Node server; on serverless hosting, schedule it with next/server after().
export function reportIncident(incident: Incident): void {
  try {
    const kind = incident.kind;
    const job = typeof incident.job === "string" && JOBS.has(incident.job) ? incident.job : undefined;
    const ids: Record<string, string> = {};
    for (const key of ["orderId", "refundId", "permitId", "stripeSessionId", "stripeRefundId", "paymentIntentId", "notificationId"] as const) {
      const value = incident[key];
      if (typeof value === "string" && (UUID.test(value) || STRIPE_ID.test(value))) ids[key] = value;
    }
    const { severity, title: message } = definitions[kind];
    const ref = randomBytes(4).toString("hex");
    const error = incident.error;
    const location = sourceLocation(error);
    const detail = errorContext(error);
    const propertyId = currentPropertyId(error);
    const property = kind === "scheduled_job_missed" ? "All properties" : propertyId === undefined ? "Unknown property" : propertyNames.get(propertyId)?.name ?? `Property ${propertyId}`;
    const record = { ref, location, property, ...(propertyId !== undefined && { propertyId }), kind, severity, ...(job && { job }), errorClass: detail.errorClass, ...detail.codes,
      environment: process.env.NODE_ENV ?? "development", release: process.env.APP_RELEASE, ...ids, message };
    console.error(JSON.stringify(record));
    const fingerprint = JSON.stringify(kind === "refund_failed" && ids.refundId
      ? [propertyId ?? null, kind, ids.refundId]
      : [propertyId ?? null, kind, job, detail.errorClass, detail.codes]);
    trackDelivery(deliver(propertyId, fingerprint, kind, record, ids, detail, "slack"));
    if (propertyId !== undefined && definitions[kind].money && process.env.ALERT_EMAIL) {
      trackDelivery(deliver(propertyId, fingerprint + ":email", kind, record, ids, detail, "email"));
    }
  } catch { /* Reporting never escapes into application control flow. */ }
}

function trackDelivery(work: Promise<void>): void {
  const delivery = work.catch(() => {});
  pendingDeliveries.add(delivery);
  void delivery.then(() => pendingDeliveries.delete(delivery));
}

// The failed refund is the durable outbox entry. Each configured channel has its own receipt.
export async function retryRefundAlerts(): Promise<void> {
  const propertyId = currentPropertyId();
  const slack = Boolean(process.env.SLACK_ALERT_WEBHOOK_URL);
  const email = Boolean(process.env.ALERT_EMAIL) && mailConfigured();
  if (propertyId === undefined || (!slack && !email)) return;
  const refunds = await unscopedQuery<{ id: string; orderId: string; stripeRefundId: string | null }>(`
    SELECT r.id,r.order_id,r.stripe_refund_id FROM refunds r
    JOIN LATERAL (
      SELECT min(coalesce(l.last_posted_at,to_timestamp(0))) AS last_attempt
      FROM (VALUES ('', $2::boolean), (':email', $3::boolean)) channel(suffix,enabled)
      LEFT JOIN incident_alert_limits l ON l.property_id=r.property_id AND l.kind='refund_failed'
        AND l.fingerprint=format('[%s,"refund_failed","%s"]%s',r.property_id,r.id,channel.suffix)
      WHERE channel.enabled
        AND l.delivered_at IS NULL
    ) due ON due.last_attempt IS NOT NULL
    WHERE r.property_id=$1 AND r.status='failed'
    ORDER BY due.last_attempt,r.created_at,r.id LIMIT 10
  `, [propertyId, slack, email]);
  for (const refund of refunds) {
    reportIncident({ kind: "refund_failed", refundId: refund.id, orderId: refund.orderId,
      stripeRefundId: refund.stripeRefundId ?? undefined });
  }
}

export async function recordCronFinish(): Promise<void> {
  try {
    await unscopedQuery("UPDATE properties SET cron_finished_at=now()");
  } catch (error) {
    reportIncident({ kind: "scheduled_job_failed", error });
  }
}

let checkingCron = false;
let lastCronCheckAt = -Infinity;
export function checkCronHeartbeat(): void {
  const now = performance.now();
  if (checkingCron || now - lastCronCheckAt < 60_000) return;
  lastCronCheckAt = now;
  checkingCron = true;
  trackDelivery((async () => {
    try {
      const [heartbeat] = await unscopedQuery<{ stale: boolean }>(
        "SELECT coalesce(max(cron_finished_at) < now()-interval '3 minutes', $1::boolean) AS stale FROM properties",
        [process.uptime() >= 300],
      );
      if (heartbeat.stale) reportIncident({ kind: "scheduled_job_missed" });
    } catch (error) {
      reportIncident({ kind: "scheduled_job_failed", error });
    } finally {
      checkingCron = false;
    }
  })());
}

async function deliver(propertyId: number | undefined, fingerprint: string, kind: Kind, record: Record<string, unknown>,
  ids: Record<string, string>, detail: ReturnType<typeof errorContext>, channel: "slack" | "email"): Promise<void> {
  const webhook = process.env.SLACK_ALERT_WEBHOOK_URL;
  const email = process.env.ALERT_EMAIL;
  if (channel === "slack" ? !webhook : !email || propertyId === undefined) return;
  const durable = kind === "refund_failed" && !!ids.refundId && propertyId !== undefined;
  if ((!durable && (fallbackLimits.get(fingerprint) ?? 0) > Date.now()) || activeDeliveries.has(fingerprint)) return;
  activeDeliveries.add(fingerprint);
  let claimed = false;
  const confirm = async () => {
    await unscopedQuery("UPDATE incident_alert_limits SET delivered_at=now() WHERE property_id=$1 AND kind=$2 AND fingerprint=$3",
      [propertyId, kind, fingerprint]);
    unconfirmedRefundAlerts.delete(fingerprint);
  };
  try {
    if (durable && unconfirmedRefundAlerts.has(fingerprint)) {
      await confirm();
      return;
    }
    let property = String(record.property);
    if (propertyId !== undefined && kind !== "database_connection_failed") {
      const cached = propertyNames.get(propertyId);
      if (cached && cached.expires >= Date.now()) property = cached.name;
      else {
        try {
          const [row] = await unscopedQuery<{ name: string }>("SELECT name FROM properties WHERE id=$1", [propertyId]);
          if (row) propertyNames.set(propertyId, { name: property = row.name, expires: Date.now() + 60_000 });
        } catch { /* During an outage the alert names the property by its ID. */ }
      }
      try {
        const rows = await unscopedQuery(`INSERT INTO incident_alert_limits(property_id,kind,fingerprint,last_posted_at) VALUES($1,$2,$3,now())
          ON CONFLICT(property_id,kind,fingerprint) DO UPDATE SET last_posted_at=now()
          WHERE incident_alert_limits.delivered_at IS NULL
            AND incident_alert_limits.last_posted_at <= now()-($4::int * interval '1 minute') RETURNING kind`,
          [propertyId, kind, fingerprint, durable ? 1 : 30]);
        if (!rows.length) {
          // Another process posted recently: remember it, so a later outage can't post a duplicate.
          if (!durable) fallbackLimits.set(fingerprint, Date.now() + WINDOW_MS);
          return;
        }
        claimed = true;
      } catch (error) {
        if (durable) throw error;
        /* Database down: the process limit above decides. */
      }
    }
    const links: { label: string; url: string }[] = [];
    const stripeId = ids.stripeSessionId ?? ids.paymentIntentId ?? ids.stripeRefundId;
    if (propertyId !== undefined && stripeId) {
      try {
        let account = stripeAccounts.get(propertyId);
        if (!account || account.expires < Date.now()) {
          const [row] = await unscopedQuery<{ stripeAccountId: string; livemode: boolean }>(
            "SELECT stripe_account_id,livemode FROM stripe_accounts WHERE property_id=$1", [propertyId]);
          account = row && /^acct_[A-Za-z0-9]+$/.test(row.stripeAccountId) && typeof row.livemode === "boolean"
            ? { ...row, expires: Date.now() + 60_000 } : undefined;
          if (account) stripeAccounts.set(propertyId, account);
        }
        if (account) links.push({ label: "Stripe", url: `https://dashboard.stripe.com/${account.stripeAccountId}/${account.livemode ? "" : "test/"}search?query=${encodeURIComponent(stripeId)}` });
      } catch { /* Missing account details never prevent an alert. */ }
    }
    if (ids.permitId && UUID.test(ids.permitId) && process.env.NEXT_PUBLIC_SITE_URL) {
      try {
        const site = new URL(process.env.NEXT_PUBLIC_SITE_URL);
        if (site.protocol === "https:" || site.protocol === "http:") {
          links.push({ label: "Permit", url: `${site.origin}/staff?permit=${ids.permitId}` });
        }
      } catch { /* An invalid site URL omits the permit link. */ }
    }
    const format = channel === "slack" ? mrkdwn : (value: string) => value;
    const { meaning, action } = definitions[kind];
    const lines = [
      `${property} \u00b7 ${record.message} (${record.severity})`,
      `*Means:* ${meaning}`,
      `*Do:* ${action}`,
      `${record.location ? `*Where:* ${record.location} \u00b7 ` : ""}*Ref:* ${record.ref}`,
    ].map(format);
    // Escape ordinary text first so Slack links retain their mrkdwn delimiters.
    if (links.length) lines.push(`*Links:* ${links.map(({ label, url }) => channel === "slack" ? `<${mrkdwn(url)}|${label}>` : url).join(" \u00b7 ")}`);
    const related = Object.entries({ ...(propertyId !== undefined && { propertyId }), ...ids }).map(([key, value]) => `${key}=${value}`).join(", ");
    if (related) lines.push(format(`*Related IDs:* ${related}`));
    const error = [detail.errorClass, ...Object.entries(detail.codes).map(([key, value]) => `${key}=${value}`)].join(" ");
    lines.push(format(`*Error:* ${error}${record.job ? ` \u00b7 *Job:* ${record.job}` : ""}`));
    lines.push(format(`*Environment:* ${record.environment} \u00b7 *Release:* ${record.release ?? "unknown"}`));
    const text = lines.join("\n");
    if (channel === "email" && email && propertyId !== undefined) {
      const { sendAccountEmail } = await import("./mail-account");
      await withProperty(propertyId, () => sendAccountEmail({
        to: email, subject: `Avant Parking: ${property} - ${kind}`, text,
      }));
    } else if (webhook) {
      const signal = AbortSignal.timeout(3_000);
      // Race also bounds transports that ignore AbortSignal.
      const response = await Promise.race([
        fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal }),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Alert timeout")), { once: true })),
      ]);
      if (!response.ok) throw new Error("Slack rejected alert");
    }
    if (durable) {
      unconfirmedRefundAlerts.add(fingerprint);
      await confirm();
      return;
    }
    for (const [key, expires] of fallbackLimits) if (expires <= Date.now()) fallbackLimits.delete(key);
    fallbackLimits.set(fingerprint, Date.now() + WINDOW_MS);
  } catch (error) {
    fallbackLimits.delete(fingerprint);
    if (claimed && !durable) {
      try {
        await unscopedQuery("UPDATE incident_alert_limits SET last_posted_at=to_timestamp(0) WHERE property_id=$1 AND kind=$2 AND fingerprint=$3",
          [propertyId, kind, fingerprint]);
      } catch { /* Slack and database both down: the next occurrence after the window posts. */ }
    }
    if (channel === "email" && error instanceof AppError && error.code === "mail_not_configured") return;
    console.error(JSON.stringify({ property: record.property, kind: "incident_delivery_failed", message: "Incident alert delivery failed" }));
  } finally { activeDeliveries.delete(fingerprint); }
}
