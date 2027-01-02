import "server-only";
import Stripe from "stripe";
import { createHash, randomUUID } from "node:crypto";
import { accountEncryptionKey, encryptAccountSecret, decryptAccountSecret } from "./account-cipher";
import { transaction } from "../sqlite";
import { saveStripeAccount as saveAccount, saveStripeWebhook, recordStripeReadiness as recordReadiness, recordStripeReadinessFailure as recordReadinessFailure } from "./property-records";
import { stripeAccountPropertyName } from "./property-scope";
import { AppError } from "./errors";
import { stripeAccountClient, verifyStripeAccount } from "../../scripts/setup-supabase";
import { mailConfigured, sendAccountEmail } from "./mail-account";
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
  const [account] = transaction(tx => tx.query<StripeAccountStatus>(`SELECT property_id, livemode, stripe_account_id,
    charges_enabled, details_reason, updated_at FROM stripe_accounts`));
  return account ?? null;
}

export async function saveStripeAccount(input: {
  secretKey: string;
}, staffId: string): Promise<StripeAccountStatus> {
  const secretKey = input.secretKey.trim();
  let checkedAt = new Date();
  let verified: Stripe.Account;
  try { verified = await verifyStripeAccount(secretKey, { STRIPE_API_BASE: process.env.STRIPE_API_BASE }); }
  catch (error) {
    if (error instanceof Stripe.errors.StripeAuthenticationError || error instanceof Stripe.errors.StripePermissionError || error instanceof TypeError) {
      throw new AppError("invalid_input", "Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again.");
    }
    if (error instanceof Error && !(error instanceof Stripe.errors.StripeError)) throw new AppError("configuration_error", error.message);
    throw error;
  }
  const [{ propertyId }] = transaction(tx => tx.query<{ propertyId: number }>("SELECT current_property() AS property_id"));
  const [previous] = transaction(tx => tx.query<{ stripeAccountId: string | null; webhookEndpointId: string | null; secretKeyCiphertext: string; livemode: boolean }>(
    "SELECT stripe_account_id,webhook_endpoint_id,secret_key_ciphertext,livemode FROM stripe_accounts",
  ));
  const oldKey = previous ? decryptAccountSecret(previous.secretKeyCiphertext, `stripe:${propertyId}:secret-key`, encryptionKey()) : null;
  const replacing = oldKey !== secretKey;
  const livemode = /^(sk|rk)_live_/.test(secretKey);
  // Test and live mode keep separate webhooks, so a mode change replaces the endpoint like an account change.
  const oldStripe = (previous?.stripeAccountId !== verified.id || previous?.livemode !== livemode) && previous?.webhookEndpointId ? stripeAccountClient(oldKey!, { STRIPE_API_BASE: process.env.STRIPE_API_BASE }) : null;
  const ciphertext = encryptAccountSecret(secretKey, `stripe:${propertyId}:secret-key`, encryptionKey());
  let account: StripeAccountStatus;
  try {
    // Same account and mode keep the webhook; a newer readiness check already stored wins.
    account = transaction(tx => saveAccount(tx, { ciphertext, livemode, stripeAccountId: verified.id,
      checkedAt: checkedAt.toISOString(), chargesEnabled: verified.charges_enabled === true || (!livemode && !verified.requirements?.disabled_reason),
      disabledReason: verified.requirements?.disabled_reason ?? null, staffId }));
  } catch (error) {
    if (error instanceof AppError && error.code === "stripe_account_taken") {
      const name = await stripeAccountPropertyName(verified.id);
      throw new AppError("invalid_input", `This Stripe account is already connected to ${name ?? "another property"}. Each property needs its own Stripe account.`);
    }
    if (error instanceof AppError && error.code === "stripe_account_locked") throw new AppError("invalid_input", "This property already takes payments through another Stripe account. Contact support to switch.");
    throw error;
  }
  try {
    await ensureStripeWebhookEndpoint();
    checkedAt = new Date();
    await refreshStripeReadiness(await verifyStripeAccount(secretKey, { STRIPE_API_BASE: process.env.STRIPE_API_BASE }), checkedAt);
  } catch (error) {
    await recordStripeReadinessFailure(checkedAt);
    reportIncident({ kind: "settings_save_failed", error });
  }
  if (replacing) {
    try {
      if (mailConfigured()) {
        const staff = transaction(tx => tx.query<{ userId: string; email: string; name: string | null }>("SELECT user_id,email,name FROM staff"));
        const actor = staff.find(member => member.userId === staffId);
        const who = actor ? actor.name ? `${actor.name} <${actor.email}>` : actor.email : "A staff member";
        await Promise.allSettled(staff.map(member => sendAccountEmail({ to: member.email,
          subject: "Stripe payment key changed",
          text: `${who} changed the Stripe payment key to ${account.livemode ? "live" : "test"} mode. After the first Stripe order, this property must keep the same Stripe account. You can replace its key. Contact support to switch accounts.`,
        })));
      }
    } catch (error) { reportIncident({ kind: "mail_delivery_failed", error }); }
  }
  if (oldStripe && previous?.webhookEndpointId) {
    try { await oldStripe.webhookEndpoints.del(previous.webhookEndpointId); }
    catch (error) {
      reportIncident({ kind: "settings_save_failed", error });
      try {
        transaction(tx => tx.query("INSERT INTO main.audit_events(id,property_id,permit_id,actor,action,details,created_at) VALUES ($1,current_property(),NULL,$2,'stripe_account_saved',$3,$4)",
          [randomUUID(), staffId, JSON.stringify({ webhookCleanupFailed: previous.webhookEndpointId }), tx.now]));
      } catch {}
    }
  }
  return (await getStripeAccount()) ?? account;
}

// Server-only credential access. Public status reads never select ciphertext or plaintext.
export async function readStripeCredential(): Promise<{ propertyId: number; key: string }> {
  const [account] = transaction(tx => tx.query<{ propertyId: number; secretKeyCiphertext: string }>(
    "SELECT property_id, secret_key_ciphertext FROM stripe_accounts",
  ));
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
  const [account] = transaction(tx => tx.query<{ propertyId: number; webhookSecretCiphertext: string | null }>(
    "SELECT property_id, webhook_secret_ciphertext FROM stripe_accounts",
  ));
  return account?.webhookSecretCiphertext
    ? decryptAccountSecret(account.webhookSecretCiphertext, `stripe:${account.propertyId}:webhook-secret`, encryptionKey()) : null;
}

export async function ensureStripeWebhookEndpoint(): Promise<void> {
  const [account] = transaction(tx => tx.query<{ propertyId: number; webhookEndpointId: string | null; webhookSecretCiphertext: string | null; secretKeyCiphertext: string; slug: string }>(
    "SELECT a.property_id,a.webhook_endpoint_id,a.webhook_secret_ciphertext,a.secret_key_ciphertext,p.slug FROM stripe_accounts a JOIN properties p ON p.id=a.property_id",
  ));
  if (!account) throw new AppError("payments_not_configured", "payments_not_configured");
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site || !URL.canParse(site) || !["http:", "https:"].includes(new URL(site).protocol)) {
    throw new AppError("configuration_error", "Set the website address before saving payment settings.");
  }
  const plaintextKey = decryptAccountSecret(account.secretKeyCiphertext, `stripe:${account.propertyId}:secret-key`, encryptionKey());
  const stripe = stripeAccountClient(plaintextKey, { STRIPE_API_BASE: process.env.STRIPE_API_BASE });
  const webhookUrl = `${new URL(site).origin}/api/stripe/webhook/${account.slug}`;
  const enabled_events: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = ["account.updated", "checkout.session.completed", "checkout.session.expired", "refund.created", "refund.updated", "refund.failed", "charge.refund.updated"];
  if (account.webhookEndpointId && account.webhookSecretCiphertext) {
    try {
    const existing = await stripe.webhookEndpoints.retrieve(account.webhookEndpointId);
    if (existing.status === "disabled" || "deleted" in existing) throw new Stripe.errors.StripeInvalidRequestError({ message: "Endpoint unavailable", code: "resource_missing" });
    if (existing.url !== webhookUrl || (existing.enabled_events && !existing.enabled_events.includes("account.updated"))) await stripe.webhookEndpoints.update(existing.id, { url: webhookUrl, enabled_events });
    transaction(tx => saveStripeWebhook(tx, { webhookUrl, ciphertext: account.secretKeyCiphertext }));
    await removeOrphanedEndpoints(stripe, webhookUrl, existing.id);
    return;
    } catch (error) { if (!(error instanceof Stripe.errors.StripeInvalidRequestError) || error.code !== "resource_missing") throw error; }
  }
  const idempotencyKey = `webhook:${account.propertyId}:${account.webhookEndpointId ?? "new"}:${createHash("sha256").update(`${plaintextKey}:${webhookUrl}`).digest("hex")}`;
  let endpoint = await stripe.webhookEndpoints.create({ url: webhookUrl, enabled_events }, { idempotencyKey });
  try { await stripe.webhookEndpoints.retrieve(endpoint.id); }
  catch (error) {
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError) || error.code !== "resource_missing") throw error;
    endpoint = await stripe.webhookEndpoints.create({ url: webhookUrl, enabled_events }, { idempotencyKey: `${idempotencyKey}:${randomUUID()}` });
    await stripe.webhookEndpoints.retrieve(endpoint.id);
  }
  if (!endpoint.secret) throw new AppError("configuration_error", "Stripe did not return a webhook signing secret.");
  const saved = transaction(tx => saveStripeWebhook(tx, { webhookEndpointId: endpoint.id,
    webhookSecretCiphertext: encryptAccountSecret(endpoint.secret!, `stripe:${account.propertyId}:webhook-secret`, encryptionKey()),
    ciphertext: account.secretKeyCiphertext, webhookUrl }));
  if (!saved && (await readStripeCredential()).key !== plaintextKey) await stripe.webhookEndpoints.del(endpoint.id);
  else await removeOrphanedEndpoints(stripe, webhookUrl, endpoint.id);
}

/**
 * Deletes this property's other endpoints at the same address. Their signing secrets are gone, so every
 * delivery to them fails, and Stripe holds a paying guest on its page for about 10 seconds waiting on them.
 */
async function removeOrphanedEndpoints(stripe: Stripe, webhookUrl: string, keepId: string): Promise<void> {
  try {
    // An account has at most 16 endpoints, so one page holds them all.
    const { data } = await stripe.webhookEndpoints.list({ limit: 100 });
    for (const orphan of data.filter(endpoint => endpoint.url === webhookUrl && endpoint.id !== keepId)) {
      await stripe.webhookEndpoints.del(orphan.id);
    }
  } catch (error) { reportIncident({ kind: "settings_save_failed", error }); }
}

export async function refreshStripeReadiness(account: Stripe.Account, checkedAt: Date): Promise<void> {
  // Test keys charge before Stripe activates the account for live payments, so only a disabled account blocks them.
  const change = transaction(tx => recordReadiness(tx, { stripeAccountId: account.id,
    checkedAt: checkedAt.toISOString(), chargesEnabled: account.charges_enabled === true,
    disabledReason: account.requirements?.disabled_reason ?? null }));
  if (change?.was && !change.now) {
    const [saved] = transaction(tx => tx.query<{ detailsReason: string | null }>("SELECT details_reason FROM stripe_accounts"));
    reportIncident({ kind: "stripe_account_restricted", error: new AppError("configuration_error", saved?.detailsReason ?? "Charges disabled") });
  }
}

export async function recordStripeReadinessFailure(checkedAt: Date): Promise<void> {
  transaction(tx => recordReadinessFailure(tx, checkedAt.toISOString()));
}

export async function runStripeAccountJob(deadline: number): Promise<void> {
  if (performance.now() + 15_000 > deadline) return;
  const [account] = transaction(tx => tx.query<{ webhookEndpointId: string | null; webhookUrl: string | null; slug: string; readinessDue: number; chargesEnabled: boolean }>(`
    SELECT a.webhook_endpoint_id,a.webhook_url,p.slug,a.charges_enabled,
      (a.readiness_checked_at IS NULL OR a.readiness_checked_at <= strftime('%Y-%m-%dT%H:%M:%fZ', $1, CASE WHEN a.charges_enabled THEN '-6 hours' ELSE '-5 minutes' END)) AS readiness_due
    FROM stripe_accounts a JOIN properties p ON p.id=a.property_id`, [tx.now]));
  if (!account) return;
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  const target = site ? `${new URL(site).origin}/api/stripe/webhook/${account.slug}` : null;
  if (account.readinessDue || (account.chargesEnabled && account.webhookEndpointId !== null && account.webhookUrl !== target)) {
    const checkedAt = new Date();
    try {
      await ensureStripeWebhookEndpoint();
      const credential = await readStripeCredential();
      const stripe = stripeAccountClient(credential.key, { STRIPE_API_BASE: process.env.STRIPE_API_BASE });
      await refreshStripeReadiness(await stripe.accounts.retrieve(null), checkedAt);
    } catch (error) {
      await recordStripeReadinessFailure(checkedAt);
      throw error;
    }
  }
}
