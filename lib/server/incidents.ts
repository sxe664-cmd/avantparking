import "server-only";
import { currentPropertyId, unscopedQuery, withProperty } from "../db";
import { AppError } from "./errors";

const definitions = {
  stripe_account_restricted: ["error", "Stripe account charges disabled"],
  guest_checkout_failed: ["error", "Guest checkout request failed"],
  payment_settlement_failed: ["error", "Payment return settlement failed"],
  stripe_webhook_failed: ["error", "Stripe webhook processing failed"],
  refund_failed: ["error", "Stripe refund failed"],
  scheduled_job_missed: ["error", "Parking scheduled job did not run"],
  scheduled_job_failed: ["error", "Parking scheduled job failed"],
  staff_mutation_failed: ["error", "Staff change failed"],
  settings_save_failed: ["error", "Settings could not be saved"],
  database_connection_failed: ["error", "Idle database connection failed"],
  checkout_expiry_failed: ["warning", "Stripe checkout could not be expired"],
  checkout_missing: ["warning", "Stripe does not know checkout"],
  mail_delivery_failed: ["error", "Brevo could not send email"],
  notification_job_failed: ["error", "Notification job failed"],
  notification_gave_up: ["error", "Notification exhausted delivery attempts"],
  unexpected_request_error: ["error", "Unexpected server request error"],
  mail_account_unreadable: ["error", "Saved mail account could not be read"],
} as const satisfies Record<Kind, readonly ["error" | "warning", string]>;
export type Kind = "stripe_account_restricted" | "guest_checkout_failed" | "payment_settlement_failed" | "stripe_webhook_failed" | "scheduled_job_failed" | "staff_mutation_failed"
  | "refund_failed" | "scheduled_job_missed" | "settings_save_failed" | "database_connection_failed" | "checkout_expiry_failed"
  | "checkout_missing" | "mail_delivery_failed" | "notification_job_failed"
  | "notification_gave_up" | "mail_account_unreadable" | "unexpected_request_error";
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

const propertyNames = new Map<number, { name: string; expires: number }>();
const fallbackLimits = new Map<string, number>();
const activeDeliveries = new Set<string>();
const pendingDeliveries = new Set<Promise<void>>();
const unconfirmedRefundAlerts = new Set<string>();
const MONEY_KINDS = new Set<Kind>(["payment_settlement_failed", "stripe_webhook_failed", "refund_failed", "stripe_account_restricted", "checkout_missing"]);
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
    const [severity, message] = definitions[kind];
    const error = incident.error;
    const detail = errorContext(error);
    const propertyId = currentPropertyId(error);
    const property = kind === "scheduled_job_missed" ? "All properties" : propertyId === undefined ? "Unknown property" : propertyNames.get(propertyId)?.name ?? `Property ${propertyId}`;
    const record = { property, ...(propertyId !== undefined && { propertyId }), kind, severity, ...(job && { job }), errorClass: detail.errorClass, ...detail.codes,
      environment: process.env.NODE_ENV ?? "development", release: process.env.APP_RELEASE, ...ids, message };
    console.error(JSON.stringify(record));
    const fingerprint = JSON.stringify(kind === "refund_failed" && ids.refundId
      ? [propertyId ?? null, kind, ids.refundId]
      : [propertyId ?? null, kind, job, detail.errorClass, detail.codes]);
    trackDelivery(deliver(propertyId, fingerprint, kind, record, ids, detail, "slack"));
    if (propertyId !== undefined && MONEY_KINDS.has(kind) && process.env.ALERT_EMAIL) {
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
  const email = Boolean(process.env.ALERT_EMAIL);
  if (propertyId === undefined || (!slack && !email)) return;
  const refunds = await unscopedQuery<{ id: string; orderId: string; stripeRefundId: string | null }>(`
    SELECT r.id,r.order_id,r.stripe_refund_id FROM refunds r
    JOIN LATERAL (
      SELECT min(coalesce(l.last_posted_at,to_timestamp(0))) AS last_attempt
      FROM (VALUES ('', $2::boolean), (':email', $3::boolean)) channel(suffix,enabled)
      LEFT JOIN incident_alert_limits l ON l.property_id=r.property_id AND l.kind='refund_failed'
        AND l.fingerprint=format('[%s,"refund_failed","%s"]%s',r.property_id,r.id,channel.suffix)
      WHERE channel.enabled AND (channel.suffix='' OR EXISTS (SELECT 1 FROM mail_account m WHERE m.property_id=r.property_id))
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
    const text = [
      `${property} · ${record.message} (${record.severity})`,
      `*Environment:* ${record.environment} · *Release:* ${record.release ?? "unknown"}`,
      `*Kind:* ${kind}${record.job ? ` · *Job:* ${record.job}` : ""}`,
      `*Related IDs:* ${Object.entries({ ...(propertyId !== undefined && { propertyId }), ...ids }).map(([key, value]) => `${key}=${value}`).join(", ") || "none"}`,
      `*Error:* ${detail.errorClass} ${Object.entries(detail.codes).map(([key, value]) => `${key}=${value}`).join(" ")}`,
    ].map(mrkdwn).join("\n");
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
