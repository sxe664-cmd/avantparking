import "server-only";
import { createHash } from "node:crypto";
import { formatDateTime, formatMoney } from "../format";
import { createPermitToken } from "../token";
import type { NotificationKind, Permit, Settings } from "../types";
import { AppError } from "./errors";
import { sendAccountEmail } from "./mail-account";

const titles: Record<NotificationKind, string> = {
  confirmation: "Parking confirmed", extension: "Parking extended", expiring: "Your parking expires soon", expired: "Your parking has expired",
};
const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
export async function sendPermitEmail(kind: NotificationKind, permit: Permit, settings: Settings, amountCents: number, dedupeKey: string): Promise<void> {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL is required.");
  const link = `${site.replace(/\/$/, "")}/p/${createPermitToken(permit.id)}`;
  const title = titles[kind];
  const lines = [settings.propertyName, `Plate: ${permit.plate}`,
    ...(permit.room ? [`Room: ${permit.room}`] : []),
    `Valid until: ${formatDateTime(permit.endsAt, settings.timezone)}`, `Amount: ${formatMoney(amountCents)}`];
  const messageId = `<${createHash("sha256").update(dedupeKey).digest("hex")}@avantparking>`;
  await sendAccountEmail({ to: permit.email, subject: title, messageId,
    text: [title, ...lines, `View your permit: ${link}`].join("\n"),
    html: `<h1>${escape(title)}</h1>${lines.map(line => `<p>${escape(line)}</p>`).join("")}<p><a href="${escape(link)}">View your permit</a></p>`,
  });
}

