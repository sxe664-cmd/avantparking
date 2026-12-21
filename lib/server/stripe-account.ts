import "server-only";
import Stripe from "stripe";
import { createHash } from "node:crypto";
import { accountEncryptionKey, encryptAccountSecret, decryptAccountSecret } from "./account-cipher";
import { query } from "../db";
import { AppError } from "./errors";
import { stripeAccountClient, verifyStripeAccount } from "../../scripts/setup-supabase";
import { reportIncident } from "./incidents";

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
  secretKey: string;
}, staffId: string): Promise<StripeAccountStatus> {
  const secretKey = input.secretKey.trim();
  let verified: Stripe.Account;
  try { verified = await verifyStripeAccount(secretKey, { STRIPE_API_BASE: process.env.STRIPE_API_BASE }); }
  catch (error) {
    if (error instanceof Stripe.errors.StripeAuthenticationError || error instanceof Stripe.errors.StripePermissionError || error instanceof TypeError) {
      throw new AppError("invalid_input", "Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again.");
    }
    if (error instanceof Error && !(error instanceof Stripe.errors.StripeError)) throw new AppError("configuration_error", error.message);
    throw error;
  }
  const [{ propertyId }] = await query<{ propertyId: number }>("SELECT current_property_id() AS property_id");
  const [previous] = await query<{ webhookEndpointId: string | null; secretKeyCiphertext: string }>(
    "SELECT webhook_endpoint_id,secret_key_ciphertext FROM stripe_accounts WHERE property_id=current_property_id()",
  );
  const oldKey = previous ? decryptAccountSecret(previous.secretKeyCiphertext, `stripe:${propertyId}:secret-key`, encryptionKey()) : null;
  const replacing = oldKey !== secretKey;
  const oldStripe = replacing && previous?.webhookEndpointId ? stripeAccountClient(oldKey!, { STRIPE_API_BASE: process.env.STRIPE_API_BASE }) : null;
  const ciphertext = encryptAccountSecret(secretKey, `stripe:${propertyId}:secret-key`, encryptionKey());
  const [account] = await query<StripeAccountStatus>(`WITH saved AS (
    INSERT INTO stripe_accounts(secret_key_ciphertext, livemode, stripe_account_id, charges_enabled, details_reason, updated_by)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (property_id) DO UPDATE SET secret_key_ciphertext=excluded.secret_key_ciphertext,
      livemode=excluded.livemode, stripe_account_id=excluded.stripe_account_id,
      charges_enabled=excluded.charges_enabled, details_reason=excluded.details_reason,
      webhook_endpoint_id=CASE WHEN stripe_accounts.secret_key_ciphertext=$7 THEN stripe_accounts.webhook_endpoint_id END,
      webhook_secret_ciphertext=CASE WHEN stripe_accounts.secret_key_ciphertext=$7 THEN stripe_accounts.webhook_secret_ciphertext END, updated_at=now(), updated_by=excluded.updated_by
    RETURNING property_id, livemode, stripe_account_id, charges_enabled, details_reason, updated_at
  ), audited AS (
    INSERT INTO audit_events(property_id, permit_id, actor, action)
    SELECT property_id, NULL, $6::text, 'stripe_account_saved' FROM saved
  ) SELECT * FROM saved`, [ciphertext, /^(sk|rk)_live_/.test(secretKey), verified.id,
    verified.charges_enabled === true, verified.requirements?.disabled_reason ?? null, staffId, replacing ? null : previous?.secretKeyCiphertext]);
  await ensureStripeWebhookEndpoint();
  if (oldStripe && previous?.webhookEndpointId) {
    try { await oldStripe.webhookEndpoints.del(previous.webhookEndpointId); }
    catch (error) {
      reportIncident({ kind: "settings_save_failed", error });
      await query("INSERT INTO audit_events(permit_id,actor,action,details) VALUES (NULL,$1,'stripe_account_saved',$2)",
        [staffId, JSON.stringify({ webhookCleanupFailed: previous.webhookEndpointId })]).catch(() => {});
    }
  }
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

export async function readStripeWebhookSecret(): Promise<string | null> {
  const [account] = await query<{ propertyId: number; webhookSecretCiphertext: string | null }>(
    "SELECT property_id, webhook_secret_ciphertext FROM stripe_accounts WHERE property_id=current_property_id()",
  );
  return account?.webhookSecretCiphertext
    ? decryptAccountSecret(account.webhookSecretCiphertext, `stripe:${account.propertyId}:webhook-secret`, encryptionKey()) : null;
}

export async function ensureStripeWebhookEndpoint(): Promise<void> {
  const [account] = await query<{ propertyId: number; webhookEndpointId: string | null; webhookSecretCiphertext: string | null; secretKeyCiphertext: string; slug: string }>(
    "SELECT a.property_id,a.webhook_endpoint_id,a.webhook_secret_ciphertext,a.secret_key_ciphertext,p.slug FROM stripe_accounts a JOIN properties p ON p.id=a.property_id WHERE a.property_id=current_property_id()",
  );
  if (!account) throw new AppError("payments_not_configured", "payments_not_configured");
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site || !URL.canParse(site) || !["http:", "https:"].includes(new URL(site).protocol)) {
    throw new AppError("configuration_error", "Set the website address before saving payment settings.");
  }
  const plaintextKey = decryptAccountSecret(account.secretKeyCiphertext, `stripe:${account.propertyId}:secret-key`, encryptionKey());
  const stripe = stripeAccountClient(plaintextKey, { STRIPE_API_BASE: process.env.STRIPE_API_BASE });
  const webhookUrl = `${new URL(site).origin}/api/stripe/webhook/${account.slug}`;
  if (account.webhookEndpointId && account.webhookSecretCiphertext) {
    const existing = await stripe.webhookEndpoints.retrieve(account.webhookEndpointId);
    if (existing.url !== webhookUrl) await stripe.webhookEndpoints.update(existing.id, { url: webhookUrl });
    return;
  }
  const endpoint = await stripe.webhookEndpoints.create({
    url: webhookUrl,
    enabled_events: ["checkout.session.completed", "checkout.session.expired", "refund.created", "refund.updated", "refund.failed", "charge.refund.updated"],
  }, { idempotencyKey: `webhook:${account.propertyId}:${createHash("sha256").update(`${plaintextKey}:${webhookUrl}`).digest("hex")}` });
  if (!endpoint.secret) throw new AppError("configuration_error", "Stripe did not return a webhook signing secret.");
  const saved = await query("UPDATE stripe_accounts SET webhook_endpoint_id=$1,webhook_secret_ciphertext=$2 WHERE property_id=current_property_id() AND secret_key_ciphertext=$3 RETURNING property_id", [
    endpoint.id, encryptAccountSecret(endpoint.secret, `stripe:${account.propertyId}:webhook-secret`, encryptionKey()), account.secretKeyCiphertext,
  ]);
  if (!saved.length && (await readStripeCredential()).key !== plaintextKey) await stripe.webhookEndpoints.del(endpoint.id);
}
