import "server-only";
import path from "node:path";
import { query } from "../db";

const definitions = {
  guest_checkout_failed: ["error", "Guest checkout request failed"],
  payment_settlement_failed: ["error", "Payment return settlement failed"],
  stripe_webhook_failed: ["error", "Stripe webhook processing failed"],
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
export type Kind = "guest_checkout_failed" | "payment_settlement_failed" | "stripe_webhook_failed" | "scheduled_job_failed" | "staff_mutation_failed"
  | "settings_save_failed" | "database_connection_failed" | "checkout_expiry_failed"
  | "checkout_missing" | "mail_delivery_failed" | "notification_job_failed"
  | "notification_gave_up" | "mail_account_unreadable" | "unexpected_request_error";

type Context = { error?: unknown; orderId?: string; refundId?: string; permitId?: string;
  stripeSessionId?: string; stripeRefundId?: string; paymentIntentId?: string; notificationId?: string };
export type Incident = { [K in Kind]: Context & { kind: K } }[Kind];
let propertyCache: { name: string; expires: number } | undefined;

const fallbackLimits = new Map<string, number>();

// Never copy exception messages, payloads, or unrecognized provider fields.
function errorContext(error: unknown) {
  const source = error instanceof Error ? error as Error & Record<string, unknown> : undefined;
  const codes: Record<string, string | number> = {};
  const snake = (v: unknown): v is string => typeof v === "string" && v.length <= 60 && /^[a-z]+(_[a-z]+)*$/.test(v);
  for (const key of ["type", "code", "decline_code"]) if (snake(source?.[key])) codes[key] = source![key] as string;
  const integer = (v: unknown, min: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= 599;
  if (integer(source?.statusCode, 100)) codes.statusCode = source!.statusCode as number;
  if (integer(source?.responseCode, 200)) codes.responseCode = source!.responseCode as number;
  if (typeof source?.requestId === "string" && /^req_[A-Za-z0-9]{8,40}$/.test(source.requestId)) codes.requestId = source.requestId;
  if (source && (source.constructor.name === "DatabaseError" || typeof source.severity === "string")) {
    if (typeof source.code === "string" && /^[0-9A-Z]{5}$/.test(source.code)) codes.code = source.code;
    if (typeof source.routine === "string" && /^[a-z_][a-z0-9_]{0,60}$/.test(source.routine)) codes.routine = source.routine;
  }
  if (typeof source?.command === "string" && ["CONN", "EHLO", "HELO", "AUTH PLAIN", "AUTH LOGIN", "MAIL FROM", "RCPT TO", "DATA", "API"].includes(source.command)) codes.command = source.command;
  const name = source?.constructor.name;
  const errorClass = typeof name === "string" && /^[A-Z][A-Za-z]{0,40}Error$/.test(name) ? name : "Error";
  const frames: string[] = [];
  const header = source ? `${source.name}: ${source.message}` : "";
  const stack = source?.stack;
  // The complete (possibly multiline) header must be removed before parsing frames.
  const body = typeof stack === "string" && stack.startsWith(header + "\n") ? stack.slice(header.length + 1) : "";
  for (const frame of body.split("\n")) {
    const match = /^\s*at (?:(.*?) \()?(.+?):(\d+):\d+\)?$/.exec(frame);
    if (!match) continue;
    const file = path.relative(process.cwd(), match[2].replace(/^file:\/\//, "")).replaceAll("\\", "/");
    if (!/^(app|lib)\/[a-z0-9_\-/()\[\].]+\.(ts|tsx|js|mjs)$/.test(file)) continue;
    if (match[1] && !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(match[1])) continue;
    frames.push(`${file}:${match[3]} (${match[1] || "anonymous"})`);
    if (frames.length === 3) break;
  }
  return { errorClass, codes, frames };
}
const mrkdwn = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const activeDeliveries = new Set<string>();
const pendingDeliveries = new Set<Promise<void>>();
// Test-only drain; request paths never wait for alert delivery.
export function resetIncidentLimits(): void { fallbackLimits.clear(); }
export async function flushIncidents(): Promise<void> {
  while (pendingDeliveries.size) await Promise.all([...pendingDeliveries]);
}

export function reportIncident(incident: Incident): void {
  try {
    const property = propertyCache?.name ?? process.env.ALERT_PROPERTY_NAME ?? "Avant Parking";
    const ids: Record<string, string> = {};
    for (const key of ["orderId", "refundId", "permitId", "stripeSessionId", "stripeRefundId", "paymentIntentId", "notificationId"] as const) {
      const value = incident[key];
      if (typeof value === "string" && (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
        || /^(cs_(test_|live_)?|pi_|re_)[A-Za-z0-9]{20,}$/.test(value))) ids[key] = value;
    }
    const kind = incident.kind;
    const [severity, message] = definitions[kind];
    const detail = errorContext(incident.error);
    const record = { ...detail, property, kind, severity, environment: process.env.NODE_ENV ?? "development", release: process.env.APP_RELEASE, ...ids, message };
    console.error(JSON.stringify(record));
    const delivery = Promise.resolve().then(async () => {
      let property = record.property;
      const webhook = process.env.SLACK_ALERT_WEBHOOK_URL;
      if (!webhook) return;
      if (kind !== "database_connection_failed" && (!propertyCache || propertyCache.expires < Date.now())) {
        try {
          const [settings] = await query<{ propertyName: string }>("SELECT property_name FROM settings WHERE id=1");
          if (settings?.propertyName) {
            property = settings.propertyName;
            propertyCache = { name: property, expires: Date.now() + 60_000 };
          }
        } catch { /* Use the configured fallback during an outage. */ }
      }
      const fingerprint = JSON.stringify([kind, detail.errorClass, detail.codes, detail.frames[0]]);
      const key = JSON.stringify([property, fingerprint]);
      if ((fallbackLimits.get(key) ?? 0) > Date.now()) return;
      if (activeDeliveries.has(key)) return;
      activeDeliveries.add(key);
      let claimed = false;
      try {
        try {
          const rows = await query(`INSERT INTO incident_alert_limits(property,kind,fingerprint,last_posted_at) VALUES($1,$2,$3,now())
            ON CONFLICT(property,kind,fingerprint) DO UPDATE SET last_posted_at=now()
            WHERE incident_alert_limits.last_posted_at <= now()-interval '30 minutes' RETURNING property`, [property, kind, fingerprint]);
          if (!rows.length) return;
          claimed = true;
        } catch { /* Fall back to the process limit. */ }
        if ((fallbackLimits.get(key) ?? 0) > Date.now()) return;
        const text = [
          `${property} \u00b7 ${message} (${severity})`,
          `*Environment:* ${record.environment} \u00b7 *Release:* ${record.release ?? "unknown"}`,
          `*Kind:* ${kind}`,
          `*Related IDs:* ${Object.entries(ids).map(([key, value]) => `${key}=${value}`).join(", ") || "none"}`,
          `*Error:* ${detail.errorClass} ${Object.entries(detail.codes).map(([key, value]) => `${key}=${value}`).join(" ")}`,
          `*Where:* ${detail.frames.join("; ") || "unavailable"}`,
        ].map(mrkdwn).join("\n");
        // Race also bounds test transports that ignore AbortSignal.
        const signal = AbortSignal.timeout(3_000);
        const response = await Promise.race([
          fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal }),
          new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Alert timeout")), { once: true })),
        ]);
        if (!response.ok) throw new Error("Slack rejected alert");
        for (const [oldKey, expires] of fallbackLimits) if (expires <= Date.now()) fallbackLimits.delete(oldKey);
        fallbackLimits.set(key, Date.now() + 30 * 60_000);
      } catch {
        fallbackLimits.delete(key);
        if (claimed) {
          try { await query("UPDATE incident_alert_limits SET last_posted_at=to_timestamp(0) WHERE property=$1 AND kind=$2 AND fingerprint=$3", [property, kind, fingerprint]); } catch { /* Best effort during database outage. */ }
        }
        console.error(JSON.stringify({ property, kind: "incident_delivery_failed", message: "Incident alert delivery failed" }));
      } finally { activeDeliveries.delete(key); }
    }).catch(() => { /* Reporting must never escape into application control flow. */ });
    pendingDeliveries.add(delivery);
    void delivery.then(() => pendingDeliveries.delete(delivery));
  } catch { /* Includes hostile getters, malformed errors, serialization and console failures. */ }
}
