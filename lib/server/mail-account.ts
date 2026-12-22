import "server-only";
import { reportIncident } from "./incidents";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import nodemailer from "nodemailer";
import type { input } from "zod";
import { currentPropertyId, query } from "../db";
import type { MailAccount } from "../types";
import { mailAccountSchema } from "../validation";
import { AppError } from "./errors";

export type PropertyMailAccount = MailAccount & { replyTo: string; healthy: boolean };
export const propertyMailSchema = mailAccountSchema.extend({
  replyTo: mailAccountSchema.shape.address.optional(),
});
type MailAccountInput = Omit<input<typeof propertyMailSchema>, "senderName"> & { senderName?: string };

export const SMTP_SEND_TIMEOUT_MS = 10_000;

function encryptionKey(): Buffer {
  const secret = process.env.MAIL_SECRET_KEY;
  if (!secret || secret.trim().length < 32) {
    throw new AppError("configuration_error", "Set MAIL_SECRET_KEY to a random secret of at least 32 characters.");
  }
  return createHash("sha256").update(secret).digest();
}

function encryptPassword(password: string, address: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([currentPropertyId(), address])));
  const encrypted = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return "v2:" + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function decryptPassword(ciphertext: string, address: string): string {
  const key = encryptionKey();
  try {
    const versioned = ciphertext.startsWith("v2:");
    const encoded = versioned ? ciphertext.slice(3) : ciphertext;
    const data = Buffer.from(encoded, "base64");
    if (data.length <= 28 || data.toString("base64") !== encoded) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(versioned ? JSON.stringify([currentPropertyId(), address]) : address));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new AppError("configuration_error", "The saved Brevo SMTP key could not be read. Save it again in Settings.");
  }
}

async function mailQuery<T>(sql: string, values?: unknown[]): Promise<T[]> {
  try {
    return await query<T>(sql, values);
  } catch (error) {
    reportIncident({ kind: "mail_account_unreadable", error });
    throw new AppError("configuration_error", "The mail account settings could not be accessed.");
  }
}

export async function getMailAccount(): Promise<PropertyMailAccount | null> {
  const [account] = await mailQuery<PropertyMailAccount>(`
    SELECT login, address, sender_name, coalesce(reply_to,address) AS reply_to, password_ciphertext <> '' AS has_password, password_ciphertext <> '' AND delivery_failed_at IS NULL AS healthy FROM mail_account WHERE property_id = current_property_id()
  `);
  return account ?? null;
}

export async function saveMailAccount(input: MailAccountInput, staffId: string): Promise<PropertyMailAccount> {
  const [property] = await mailQuery<{ name: string }>("SELECT name FROM properties");
  const parsed = propertyMailSchema.safeParse({ ...input, senderName: input.senderName?.trim() || `${property.name} Parking`, replyTo: input.replyTo || input.address });
  if (!parsed.success) throw new AppError("configuration_error", parsed.error.issues[0].message);
  const { login, address, senderName, replyTo } = parsed.data;
  const columns = "login, address, sender_name, coalesce(reply_to,address) AS reply_to, password_ciphertext <> '' AS has_password, delivery_failed_at IS NULL AS healthy";
  const [account] = parsed.data.smtpKey
    ? await mailQuery<PropertyMailAccount>(`
      WITH saved AS (INSERT INTO mail_account (id, address, login, sender_name, reply_to, password_ciphertext, updated_by, delivery_failed_at)
      VALUES (current_property_id(), $1, $2, $3, $4, $5, $6, now())
      ON CONFLICT (property_id) DO UPDATE SET address=excluded.address, login=excluded.login,
        sender_name=excluded.sender_name, reply_to=excluded.reply_to, password_ciphertext=excluded.password_ciphertext,
        updated_by=excluded.updated_by, updated_at=now(), delivery_failed_at=now()
      RETURNING ${columns}), audit AS (
        INSERT INTO audit_events(permit_id,actor,action,details)
        SELECT NULL,$6::uuid::text,'email_account_saved','{}'::jsonb FROM saved
      ) SELECT * FROM saved
    `, [address, login, senderName, replyTo, encryptPassword(parsed.data.smtpKey, address, encryptionKey()), staffId])
    : await mailQuery<PropertyMailAccount>(`
      WITH saved AS (UPDATE mail_account SET login=$2, sender_name=$3, reply_to=$4, updated_by=$5, updated_at=now(),
        delivery_failed_at=CASE WHEN login <> $2 THEN now() ELSE delivery_failed_at END
      WHERE property_id=current_property_id() AND address=$1 AND password_ciphertext <> ''
      RETURNING ${columns}), audit AS (
        INSERT INTO audit_events(permit_id,actor,action,details)
        SELECT NULL,$5::uuid::text,'email_account_saved','{}'::jsonb FROM saved
      ) SELECT * FROM saved
    `, [address, login, senderName, replyTo, staffId]);
  if (!account) throw new AppError("mail_password_required", "Enter the Brevo SMTP key to set up email or change the sender email.");
  return account;
}

export async function getMailAccountHealth(): Promise<boolean> {
  const [account] = await mailQuery<{ healthy: boolean }>("SELECT password_ciphertext <> '' AND delivery_failed_at IS NULL AS healthy FROM mail_account WHERE property_id=current_property_id()");
  return account?.healthy ?? false;
}

async function recordDeliveryHealth(account: { login: string; passwordCiphertext: string }, healthy: boolean): Promise<void> {
  try {
    await query(
      "UPDATE mail_account SET delivery_failed_at=CASE WHEN $3::boolean THEN NULL ELSE now() END WHERE property_id=current_property_id() AND password_ciphertext=$1 AND login=$2",
      [account.passwordCiphertext, account.login, healthy],
    );
  } catch {
    console.warn("Could not update email delivery health for property", currentPropertyId());
  }
}

export async function sendAccountEmail(message: {
  to: string; subject: string; text: string; html?: string; messageId?: string;
  attachments?: { filename: string; path: string; cid: string }[];
}, staffTest = false): Promise<void> {
  const [account] = await mailQuery<{ login: string; address: string; senderName: string; replyTo: string; passwordCiphertext: string }>(`
    SELECT login, address, sender_name, coalesce(reply_to,address) AS reply_to, password_ciphertext FROM mail_account WHERE property_id = current_property_id()
  `);
  if (!account?.passwordCiphertext) {
    throw new AppError("mail_not_configured", "Set up Brevo email in Settings.");
  }
  let password: string;
  try { password = decryptPassword(account.passwordCiphertext, account.address); }
  catch (error) {
    reportIncident({ kind: "mail_account_unreadable", error });
    await recordDeliveryHealth(account, false);
    throw error;
  }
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
      auth: { user: account.login, pass: password },
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 5_000,
    });
    const result = await transport.sendMail({
      ...message,
      to: { address: message.to, name: "" },
      from: { address: account.address, name: account.senderName },
      replyTo: account.replyTo,
      signal: AbortSignal.timeout(SMTP_SEND_TIMEOUT_MS),
    });
    if (result.accepted.length !== 1) throw new Error();
  } catch (error) {
    const failure = error as { code?: string; command?: string; responseCode?: number };
    const rejectedCredentials = failure.code === "EAUTH" || failure.command?.startsWith("AUTH");
    const rejectedSender = failure.command === "MAIL FROM" || failure.responseCode === 553;
    const staffInputRejected = staffTest && (rejectedCredentials || rejectedSender) && (failure.responseCode ?? 0) >= 500;
    if (!staffInputRejected) reportIncident({ kind: "mail_delivery_failed", error });
    await recordDeliveryHealth(account, false);
    if (rejectedCredentials) {
      throw new AppError("mail_send_failed", "Brevo did not accept that login and key. Check both and try again.");
    }
    if (rejectedSender) {
      throw new AppError("mail_send_failed", "Brevo does not allow sending from that address yet. Verify it in Brevo.");
    }
    throw new AppError("mail_send_failed", "Brevo could not send the email. Check the SMTP login and key, verify the sender in Brevo, and make sure blocking unknown IPs for SMTP keys is off in Brevo Settings > Security > Authorized IPs.");
  }
  await recordDeliveryHealth(account, true);
}

export async function sendTestEmail(to: string): Promise<void> {
  const recipient = mailAccountSchema.shape.address.safeParse(to);
  if (!recipient.success) throw new AppError("configuration_error", "Enter a valid test recipient email address.");
  await sendAccountEmail({
    to: recipient.data,
    subject: "Avant Parking test email",
    text: "The Avant Parking sending account is working.",
  }, true);
}
