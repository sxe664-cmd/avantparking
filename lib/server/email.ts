import "server-only";
import { Resend } from "resend";
import { formatDateTime, formatMoney } from "../format";
import { createPermitToken } from "../token";
import type { NotificationKind, Permit, Settings } from "../types";

const titles: Record<NotificationKind, string> = {
  confirmation: "Parking confirmed", extension: "Parking extended", expiring: "Your parking expires soon", expired: "Your parking has expired",
};
const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
export async function sendPermitEmail(kind: NotificationKind, permit: Permit, settings: Settings, amountCents: number, dedupeKey: string): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!key || !from) throw new Error("RESEND_API_KEY and EMAIL_FROM are required");
  if (!site) throw new Error("NEXT_PUBLIC_SITE_URL is required");
  const link = `${site.replace(/\/$/, "")}/p/${createPermitToken(permit.id)}`;
  const title = titles[kind];
  const lines = [settings.propertyName, `Plate: ${permit.plate}`, `Room: ${permit.room}`, `Valid until: ${formatDateTime(permit.endsAt, settings.timezone)}`, `Amount: ${formatMoney(amountCents)}`];
  const resend = new Resend(key, { baseUrl: process.env.RESEND_BASE_URL });
  const result = await resend.emails.send({ from, to: permit.email, subject: title,
    text: [title, ...lines, `View your permit: ${link}`].join("\n"),
    html: `<h1>${escape(title)}</h1>${lines.map(line => `<p>${escape(line)}</p>`).join("")}<p><a href="${escape(link)}">View your permit</a></p>`,
  }, { idempotencyKey: dedupeKey, signal: AbortSignal.timeout(5_000) });
  if (result.error) throw new Error(`Email delivery failed: ${result.error.message}`);
  if (!result.data?.id) throw new Error("Email provider did not acknowledge delivery");
}

