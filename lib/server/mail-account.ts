import "server-only";
import { reportIncident } from "./incidents";
import { isIPv4 } from "node:net";
import nodemailer from "nodemailer";
import { query } from "../db";
import { AppError } from "./errors";

export const SMTP_SEND_TIMEOUT_MS = 10_000;

export function mailConfigured(): boolean {
  return Boolean(process.env.SMTP_LOGIN && process.env.SMTP_KEY && process.env.MAIL_FROM);
}

export async function sendAccountEmail(message: {
  to: string; subject: string; text: string; html?: string; messageId?: string;
  attachments?: { filename: string; path: string; cid: string }[];
}, staffTest = false): Promise<void> {
  const login = process.env.SMTP_LOGIN;
  const password = process.env.SMTP_KEY;
  const address = process.env.MAIL_FROM;
  if (!login || !password || !address) {
    throw new AppError("mail_not_configured", "Email is not configured. Contact your administrator.");
  }
  const [property] = await query<{ name: string; replyTo: string | null }>(`
    SELECT p.name, s.reply_to FROM properties p
    LEFT JOIN settings s ON s.property_id=p.id WHERE p.id=current_property_id()
  `);
  if (!property) throw new AppError("configuration_error", "Parking property is missing.");
  const override = process.env.SMTP_HOST?.trim().toLowerCase() ?? "";
  const loopback = override === "localhost" || override === "::1" || override === "[::1]"
    || (isIPv4(override) && override.startsWith("127."));
  const host = loopback
    ? (override === "localhost" ? "127.0.0.1" : override.replace(/^\[|\]$/g, ""))
    : "smtp-relay.brevo.com";
  const port = loopback && process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 465;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError("configuration_error", "Set SMTP_PORT to a valid TCP port.");
  }
  try {
    const transport = nodemailer.createTransport({
      host,
      port,
      secure: !loopback,
      ignoreTLS: loopback,
      auth: { user: login, pass: password },
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 5_000,
    });
    const result = await transport.sendMail({
      ...message,
      to: { address: message.to, name: "" },
      from: { address, name: `${property.name} Parking` },
      ...(property.replyTo !== null && { replyTo: property.replyTo }),
      signal: AbortSignal.timeout(SMTP_SEND_TIMEOUT_MS),
    });
    if (result.accepted.length !== 1) throw new Error();
  } catch (error) {
    const failure = error as { code?: string; command?: string; responseCode?: number };
    const rejectedCredentials = failure.code === "EAUTH" || failure.command?.startsWith("AUTH");
    const rejectedSender = failure.command === "MAIL FROM" || failure.responseCode === 553;
    const staffInputRejected = staffTest && (rejectedCredentials || rejectedSender) && (failure.responseCode ?? 0) >= 500;
    if (!staffInputRejected) reportIncident({ kind: "mail_delivery_failed", error });
    if (rejectedCredentials) {
      throw new AppError("mail_send_failed", "Brevo did not accept that login and key. Check both and try again.");
    }
    if (rejectedSender) {
      throw new AppError("mail_send_failed", "Brevo does not allow sending from that address yet. Verify it in Brevo.");
    }
    throw new AppError("mail_send_failed", "Brevo could not send the email. Check the SMTP login and key, verify the sender in Brevo, and make sure blocking unknown IPs for SMTP keys is off in Brevo Settings > Security > Authorized IPs.");
  }
}

