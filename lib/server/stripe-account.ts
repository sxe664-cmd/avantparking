import "server-only";
import { accountEncryptionKey, encryptAccountSecret, decryptAccountSecret } from "./account-cipher";
import { query } from "../db";
import { AppError } from "./errors";

export type StripeAccountStatus = {
  propertyId: number; livemode: boolean; stripeAccountId: string | null;
  chargesEnabled: boolean; detailsReason: string | null; updatedAt: string;
};

function encryptionKey(): Buffer {
  const secret = process.env.MAIL_SECRET_KEY;
  if (!secret || secret.trim().length < 32) {
    throw new AppError("configuration_error", "Set the account encryption secret before saving payment settings.");
  }
  return accountEncryptionKey(secret);
}

export async function getStripeAccount(): Promise<StripeAccountStatus | null> {
  const [account] = await query<StripeAccountStatus>(`SELECT property_id, livemode, stripe_account_id,
    charges_enabled, details_reason, updated_at FROM stripe_accounts WHERE property_id=current_property_id()`);
  return account ?? null;
}

export async function saveStripeAccount(input: {
  secretKey: string; stripeAccountId?: string; chargesEnabled?: boolean; detailsReason?: string;
}, staffId: string): Promise<StripeAccountStatus> {
  if (!/^(sk|rk)_(test|live)_.+/.test(input.secretKey)) {
    throw new AppError("configuration_error", "Enter a Stripe secret or restricted key for test or live payments.");
  }
  const [{ propertyId }] = await query<{ propertyId: number }>("SELECT current_property_id() AS property_id");
  const ciphertext = encryptAccountSecret(input.secretKey, `stripe:${propertyId}:secret-key`, encryptionKey());
  const [account] = await query<StripeAccountStatus>(`WITH saved AS (
    INSERT INTO stripe_accounts(secret_key_ciphertext, livemode, stripe_account_id, charges_enabled, details_reason, updated_by)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (property_id) DO UPDATE SET secret_key_ciphertext=excluded.secret_key_ciphertext,
      livemode=excluded.livemode, stripe_account_id=excluded.stripe_account_id,
      charges_enabled=excluded.charges_enabled, details_reason=excluded.details_reason,
      webhook_endpoint_id=NULL, webhook_secret_ciphertext=NULL, updated_at=now(), updated_by=excluded.updated_by
    RETURNING property_id, livemode, stripe_account_id, charges_enabled, details_reason, updated_at
  ), audited AS (
    INSERT INTO audit_events(property_id, permit_id, actor, action)
    SELECT property_id, NULL, $6::text, 'stripe_account_saved' FROM saved
  ) SELECT * FROM saved`, [ciphertext, /^(sk|rk)_live_/.test(input.secretKey), input.stripeAccountId ?? null,
    input.chargesEnabled ?? false, input.detailsReason ?? null, staffId]);
  return account;
}

// Server-only credential access. Public status reads never select ciphertext or plaintext.
export async function readStripeCredential(): Promise<{ propertyId: number; key: string }> {
  const [account] = await query<{ propertyId: number; secretKeyCiphertext: string }>(
    "SELECT property_id, secret_key_ciphertext FROM stripe_accounts WHERE property_id=current_property_id()",
  );
  if (!account) throw new AppError("payments_not_configured", "payments_not_configured");
  const key = encryptionKey();
  try {
    return { propertyId: account.propertyId,
      key: decryptAccountSecret(account.secretKeyCiphertext, `stripe:${account.propertyId}:secret-key`, key) };
  } catch {
    throw new AppError("configuration_error", "The saved payment key could not be read. Save it again in Settings.");
  }
}
