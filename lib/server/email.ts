import "server-only";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { formatDateTime, formatMoney } from "../format";
import { createPermitToken } from "../token";
import type { NotificationKind, Permit, Settings } from "../types";
import { AppError } from "./errors";
import { sendAccountEmail } from "./mail-account";
import { propertyBrand, propertyLogo } from "./property-scope";

const titles: Record<NotificationKind, string> = {
  confirmation: "Parking confirmed", extension: "Parking extended", expiring: "Your parking expires soon", expired: "Your parking has expired",
};
const intros: Record<NotificationKind, string> = {
  confirmation: "You’re all set. Keep this email to view or extend your permit.",
  extension: "Your extra time has been added.",
  expiring: "Need more time? Open your permit to extend before it ends.",
  expired: "If your car is still here, please see the front desk.",
};
const navy = "#02254a";
const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
// Tables and inline styles because mail apps ignore most CSS.
function layout(title: string, intro: string, [property, ...details]: string[], link: string, logoLabel: string): string {
  // Label above value, so a long date never wraps awkwardly on a phone.
  const rows = details.map((line) => {
    const [label, ...value] = line.split(": ");
    return `<tr><td style="padding:10px 0;border-top:1px solid #e5e5e5"><div style="font-size:12px;color:#595959">${escape(label)}</div><div style="font-size:16px;font-weight:bold;color:#171717">${escape(value.join(": "))}</div></td></tr>`;
  }).join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;font-family:Helvetica,Arial,sans-serif">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e5e5e5;border-top:4px solid ${navy};border-radius:12px">
<tr><td align="center" style="padding:32px 32px 8px"><img src="cid:logo" width="120" alt="${escape(logoLabel)}" style="display:block;border:0;color:${navy};font-size:20px"></td></tr>
<tr><td align="center" style="padding:16px 24px 0">
<p style="margin:0;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#595959">${escape(property)}</p>
<h1 style="margin:8px 0;font-size:22px;color:${navy}">${escape(title)}</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:22px;color:#595959">${escape(intro)}</p></td></tr>
<tr><td style="padding:0 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>
<tr><td align="center" style="padding:24px 24px 32px"><a href="${escape(link)}" style="display:inline-block;background:${navy};color:#ffffff;text-decoration:none;font-size:15px;font-weight:bold;padding:14px 28px;border-radius:8px">View your permit</a></td></tr>
</table>
<p style="margin:16px 0 0;font-size:13px;color:#595959">Need a hand? Your front desk can help with parking.</p>
</td></tr></table>`;
}
export async function sendPermitEmail(kind: NotificationKind, permit: Permit, settings: Settings & { lotDirections?: string }, amountCents: number, dedupeKey: string): Promise<void> {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL is required.");
  const link = `${site.replace(/\/$/, "")}/p/${createPermitToken(permit.id)}`;
  const title = titles[kind];
  const brand = await propertyBrand();
  const logo = brand.hasLogo ? await propertyLogo(brand.slug) : undefined;
  const lines = [brand.name, `Plate: ${permit.plate}`,
    `Valid until: ${formatDateTime(permit.endsAt, settings.timezone)}`, `Amount: ${formatMoney(amountCents)}`];
  if (kind === "confirmation" && settings.lotDirections?.trim()) lines.push(`Directions to the lot: ${settings.lotDirections.trim()}`);
  const messageId = `<${createHash("sha256").update(dedupeKey).digest("hex")}@avantparking>`;
  await sendAccountEmail({ to: permit.email, subject: title, messageId,
    text: [title, ...lines, `View your permit: ${link}`].join("\n"),
    html: layout(title, intros[kind], lines, link, logo ? brand.name : "AvantStay"),
    attachments: [logo
      ? { filename: `${brand.slug}.${logo.type === "image/jpeg" ? "jpg" : logo.type.split("/")[1]}`, path: `data:${logo.type};base64,${logo.bytes.toString("base64")}`, cid: "logo" }
      : { filename: "avantstay.png", path: join(process.cwd(), "components/guest/avantstay-logo.png"), cid: "logo" }],
  });
}


export async function sendPayLinkEmail(guest: { plate: string; email: string }): Promise<void> {
  const brand = await propertyBrand();
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) throw new AppError("configuration_error", "NEXT_PUBLIC_SITE_URL is required.");
  const link = new URL(`/${brand.slug}`, site);
  link.searchParams.set("plate", guest.plate);
  link.searchParams.set("email", guest.email);
  const line = "Choose how long you need, agree to the terms and pay for parking.";
  try {
    await sendAccountEmail({
      to: guest.email,
      subject: `Pay for parking at ${brand.name}`,
      text: `${line}\n${link.href}`,
      html: `<p>${line}</p><a href="${escape(link.href)}" style="display:inline-block;background:${navy};color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:8px">Pay for parking</a>`,
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "mail_not_configured") {
      throw new AppError("mail_not_configured", "Guest emails are off. Connect Brevo in Settings first.");
    }
    throw error;
  }
}
