import "server-only";
import path from "node:path";
import { query } from "../db";

const definitions = {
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
export type Kind = "stripe_webhook_failed" | "scheduled_job_failed" | "staff_mutation_failed"
  | "settings_save_failed" | "database_connection_failed" | "checkout_expiry_failed"
  | "checkout_missing" | "mail_delivery_failed" | "notification_job_failed"
  | "notification_gave_up" | "mail_account_unreadable" | "unexpected_request_error";

type Context = { error?: unknown; orderId?: string; refundId?: string; permitId?: string;
  stripeSessionId?: string; stripeRefundId?: string; paymentIntentId?: string; notificationId?: string };
export type Incident = { [K in Kind]: Context & { kind: K } }[Kind];
let propertyCache: { name: string; expires: number } | undefined;

const fallbackLimits = new Map<string, number>();

// Extract only provider identifiers and app locations, never error messages or payloads.
function errorContext(error: unknown) {
  const source = error instanceof Error ? error as Error & Record<string, unknown> : undefined;
  const codes: Record<string, string | number> = {};
  for (const key of ["type", "code", "decline_code", "statusCode", "requestId", "routine", "responseCode", "command"]) {
    const value = source?.[key];
    if (typeof value === "number" || (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value))) codes[key] = value;
  }
  const name = source?.constructor.name;
  const errorClass = name && /^[A-Za-z0-9_$]{1,80}$/.test(name) ? name : undefined;
  const frames: string[] = [];
  for (const frame of source?.stack?.split("\n").slice(1) ?? []) {
    const match = /^\s*at (?:(.*?) \()?(.+?):(\d+):\d+\)?$/.exec(frame);
    if (!match) continue;
    const file = path.relative(process.cwd(), match[2].replace(/^file:\/\//, "")).replaceAll("\\", "/");
    if (!/^(lib|app|scripts|instrumentation\.)/.test(file) || !/^[A-Za-z0-9_./()[\]@-]+$/.test(file)) continue;
    const fn = match[1] && /^[A-Za-z0-9_.$ <>]+$/.test(match[1]) ? match[1] : "anonymous";
    frames.push(`${file}:${match[3]} (${fn})`);
    if (frames.length === 3) break;
  }
  return { errorClass, codes, frames };
}
const mrkdwn = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function reportIncident(incident: Incident): Promise<void> {
  let property = propertyCache?.name ?? process.env.ALERT_PROPERTY_NAME ?? "Avant Parking";
  if (incident.kind !== "database_connection_failed" && (!propertyCache || propertyCache.expires < Date.now())) {
    try {
      const [settings] = await query<{ propertyName: string }>("SELECT property_name FROM settings WHERE id=1");
      if (settings?.propertyName) {
        property = settings.propertyName;
        propertyCache = { name: property, expires: Date.now() + 60_000 };
      }
    } catch { /* Reporting must still work when the database is unavailable. */ }
  }
  const ids: Record<string, string> = {};
  for (const key of ["orderId", "refundId", "permitId", "stripeSessionId", "stripeRefundId", "paymentIntentId", "notificationId"] as const) {
    const value = incident[key];
    // Only internal UUIDs and Stripe-generated IDs are accepted, even from untyped callers.
    if (typeof value === "string" && (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
      || /^(cs_(test_|live_)?|pi_|re_)[A-Za-z0-9_]+$/.test(value))) ids[key] = value;
  }
  const [severity, message] = definitions[incident.kind];
  const detail = errorContext(incident.error);
  const record = { ...detail, property, kind: incident.kind, severity, environment: process.env.NODE_ENV ?? "development",
    release: process.env.APP_RELEASE, ...ids, message };
  console.error(JSON.stringify(record));
  const webhook = process.env.SLACK_ALERT_WEBHOOK_URL;
  if (!webhook) return;
  try {
    const fingerprint = JSON.stringify([incident.kind, detail.errorClass, detail.codes.type, detail.codes.code, detail.codes.decline_code, detail.codes.responseCode, detail.frames[0]]);
    let claimed: unknown[];
    try {
      claimed = await query<{ property: string }>(`
      INSERT INTO incident_alert_limits(property,kind,fingerprint,last_posted_at) VALUES($1,$2,$3,now())
      ON CONFLICT(property,kind,fingerprint) DO UPDATE SET last_posted_at=now()
      WHERE incident_alert_limits.last_posted_at <= now()-interval '30 minutes'
      RETURNING property`, [property, incident.kind, fingerprint]);
    } catch {
      const key = JSON.stringify([property, fingerprint]);
      const now = Date.now();
      if ((fallbackLimits.get(key) ?? 0) > now) return;
      for (const [oldKey, expires] of fallbackLimits) if (expires <= now) fallbackLimits.delete(oldKey);
      fallbackLimits.set(key, now + 30 * 60_000);
      claimed = [true];
    }
    if (!claimed.length) return;
    const text = [
      `${property} \u00b7 ${message} (${severity})`,
      `*Environment:* ${record.environment} \u00b7 *Release:* ${record.release ?? "unknown"}`,
      `*Kind:* ${incident.kind}`,
      `*Related IDs:* ${Object.entries(ids).map(([key, value]) => `${key}=${value}`).join(", ") || "none"}`,
      `*Error:* ${detail.errorClass ?? "unknown"} ${Object.entries(detail.codes).map(([key, value]) => `${key}=${value}`).join(" ")}`,
      `*Where:* ${detail.frames.join("; ") || "unavailable"}`,
    ].map(mrkdwn).join("\n");
    const response = await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: text }), signal: AbortSignal.timeout(3_000) });
    if (!response.ok) throw new Error("Slack rejected alert");
  } catch {
    console.error(JSON.stringify({ property, kind: "incident_delivery_failed", message: "Incident alert delivery failed" }));
  }
}
