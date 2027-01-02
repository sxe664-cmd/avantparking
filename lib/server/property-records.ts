import 'server-only';
import type { Tx } from '../sqlite';
import type { Settings, SettingsInput } from '../types';
import type { StripeAccountStatus } from './stripe-account';
import { AppError } from './errors';

function audit(tx: Tx, actor: string, action: string, details: object = {}) {
  tx.query('INSERT INTO main.audit_events(id,property_id,permit_id,actor,action,details,created_at) VALUES ($1,current_property(),NULL,$2,$3,$4,$5)',
    [crypto.randomUUID(), actor, action, JSON.stringify(details), tx.now]);
}
export function saveSettings(tx: Tx, s: SettingsInput, staffId: string): Settings {
  if (!tx.query('SELECT 1 FROM settings').length) throw new AppError('configuration_error', 'Parking settings are missing.');
  tx.query('UPDATE main.properties SET timezone=$1 WHERE id=current_property()', [s.timezone]);
  tx.query(`UPDATE main.settings SET capacity=$1,hourly_rate_cents=$2,nightly_rate_cents=$3,hourly_enabled=$4,
    overnight_enabled=$5,hourly_max_hours=$6,overnight_durations=$7,timezone=$8,reminder_minutes=$9,
    notify_expiring=$10,notify_expired=$11 WHERE property_id=current_property()`,
    [s.capacity, s.hourlyRateCents, s.nightlyRateCents, Number(s.hourlyEnabled), Number(s.overnightEnabled), s.hourlyMaxHours,
    JSON.stringify(s.overnightDurations), s.timezone, s.reminderMinutes, Number(s.notifyExpiring), Number(s.notifyExpired)]);
  audit(tx, staffId, 'settings_saved');
  return tx.query<Settings>(`SELECT s.id,s.capacity,s.hourly_rate_cents,s.nightly_rate_cents,s.hourly_enabled,
    s.overnight_enabled,s.hourly_max_hours,s.overnight_durations,s.timezone,s.reminder_minutes,s.notify_expiring,
    s.notify_expired,p.name AS property_name FROM settings s JOIN properties p ON p.id=s.property_id`)[0];
}
export function createLot(tx: Tx, input: { capacity: number; hourlyRateCents: number; nightlyRateCents: number; lotName: string }, staffId: string): void {
  const rows = tx.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone,lot_name)
    SELECT id,current_property(),$1,$2,$3,timezone,$4 FROM properties WHERE id=current_property()
    ON CONFLICT(property_id) DO NOTHING RETURNING id`, [input.capacity, input.hourlyRateCents, input.nightlyRateCents, input.lotName]);
  if (rows.length) audit(tx, staffId, 'settings_saved');
}
export function joinProperty(tx: Tx, input: { userId: string; email: string; name: string | null }): boolean {
  const rows = tx.query(`INSERT INTO main.staff(user_id,email,name,property_id) VALUES($1,$2,$3,current_property())
    ON CONFLICT(user_id) DO NOTHING RETURNING user_id`, [input.userId, input.email, input.name]);
  if (rows.length) audit(tx, input.userId, 'staff_joined', { email: input.email });
  return rows.length > 0;
}
export function finishSetup(tx: Tx): void {
  tx.query('UPDATE main.properties SET setup_completed_at=$1 WHERE id=current_property() AND setup_completed_at IS NULL', [tx.now]);
}
type StripeInput = { ciphertext: string; livemode: boolean; stripeAccountId: string; checkedAt: string; chargesEnabled: boolean; disabledReason: string | null; staffId: string };
type Account = StripeAccountStatus & { secretKeyCiphertext: string; webhookEndpointId: string | null; webhookSecretCiphertext: string | null; webhookUrl: string | null; readinessCheckedAt: string | null };
export function saveStripeAccount(tx: Tx, input: StripeInput): StripeAccountStatus {
  const [previous] = tx.query<Account>('SELECT * FROM stripe_accounts');
  if (previous?.stripeAccountId != null && previous.stripeAccountId !== input.stripeAccountId && tx.query("SELECT 1 FROM orders WHERE method='stripe' LIMIT 1").length) {
    throw new AppError('stripe_account_locked', 'stripe_account_locked');
  }
  const same = !!previous && previous.stripeAccountId === input.stripeAccountId && previous.livemode === input.livemode;
  const newer = same && previous.readinessCheckedAt !== null && previous.readinessCheckedAt >= input.checkedAt;
  const ready = same && previous.webhookEndpointId !== null && previous.webhookSecretCiphertext !== null;
  try {
    tx.query(`INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,charges_enabled,
      details_reason,webhook_endpoint_id,webhook_secret_ciphertext,webhook_url,readiness_checked_at,updated_at,updated_by)
      VALUES(current_property(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT(property_id) DO UPDATE SET secret_key_ciphertext=excluded.secret_key_ciphertext,livemode=excluded.livemode,
      stripe_account_id=excluded.stripe_account_id,charges_enabled=excluded.charges_enabled,details_reason=excluded.details_reason,
      webhook_endpoint_id=excluded.webhook_endpoint_id,webhook_secret_ciphertext=excluded.webhook_secret_ciphertext,
      webhook_url=excluded.webhook_url,readiness_checked_at=excluded.readiness_checked_at,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
      [input.ciphertext, Number(input.livemode), input.stripeAccountId, Number(newer ? previous.chargesEnabled : ready && input.chargesEnabled),
      newer ? previous.detailsReason : ready ? input.disabledReason : 'Webhook not registered yet', same ? previous.webhookEndpointId : null,
      same ? previous.webhookSecretCiphertext : null, same ? previous.webhookUrl : null, same ? (newer ? previous.readinessCheckedAt : input.checkedAt) : null, tx.now, input.staffId]);
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    if (failure.code === 'SQLITE_CONSTRAINT_UNIQUE' && failure.message === 'UNIQUE constraint failed: stripe_accounts.stripe_account_id') throw new AppError('stripe_account_taken', 'stripe_account_taken');
    throw error;
  }
  audit(tx, input.staffId, 'stripe_account_saved');
  return tx.query<StripeAccountStatus>('SELECT property_id,livemode,stripe_account_id,charges_enabled,details_reason,updated_at FROM stripe_accounts')[0];
}
export function saveStripeWebhook(tx: Tx, input: { ciphertext: string; webhookEndpointId?: string; webhookSecretCiphertext?: string; webhookUrl: string }): boolean {
  if (input.webhookEndpointId === undefined) return tx.query('UPDATE main.stripe_accounts SET webhook_url=$1 WHERE property_id=current_property() AND secret_key_ciphertext=$2 RETURNING property_id', [input.webhookUrl, input.ciphertext]).length > 0;
  return tx.query(`UPDATE main.stripe_accounts SET webhook_endpoint_id=$1,webhook_secret_ciphertext=$2,webhook_url=$3
    WHERE property_id=current_property() AND secret_key_ciphertext=$4 RETURNING property_id`, [input.webhookEndpointId, input.webhookSecretCiphertext ?? null, input.webhookUrl, input.ciphertext]).length > 0;
}
export function recordStripeReadiness(tx: Tx, input: { stripeAccountId: string; checkedAt: string; chargesEnabled: boolean; disabledReason: string | null }): { was: boolean; now: boolean } | undefined {
  const [previous] = tx.query<Account>(`SELECT * FROM stripe_accounts WHERE stripe_account_id=$1
    AND (readiness_checked_at IS NULL OR readiness_checked_at<$2)`, [input.stripeAccountId, input.checkedAt]);
  if (!previous) return;
  const ready = previous.webhookEndpointId !== null && previous.webhookSecretCiphertext !== null;
  const reason = ready ? input.disabledReason : 'Webhook not registered yet';
  const now = ready && (input.chargesEnabled || (!previous.livemode && reason === null));
  tx.query(`UPDATE main.stripe_accounts SET charges_enabled=$1,details_reason=$2,readiness_checked_at=$3
    WHERE property_id=current_property()`, [Number(now), reason, input.checkedAt]);
  return { was: previous.chargesEnabled, now };
}
export function recordStripeReadinessFailure(tx: Tx, checkedAt: string): void {
  tx.query(`UPDATE main.stripe_accounts SET readiness_checked_at=$1 WHERE property_id=current_property()
    AND (readiness_checked_at IS NULL OR readiness_checked_at<$1)`, [checkedAt]);
}
export function removeStaff(tx: Tx, email: string): string[] {
  const normalized = email.trim().toLowerCase();
  // Emails are not unique in staff: a login recreated in Clerk gets a new user id.
  const rows = tx.query<{ userId: string; propertyId: number; propertyName: string }>(`SELECT s.user_id,s.property_id,p.name AS property_name
    FROM main.staff s JOIN main.properties p ON p.id=s.property_id WHERE lower(s.email)=$1`, [normalized]);
  for (const staff of rows) {
    tx.query('UPDATE main.permits SET created_by=NULL WHERE property_id=$1 AND created_by=$2', [staff.propertyId, staff.userId]);
    tx.query('UPDATE main.refunds SET staff_id=NULL WHERE property_id=$1 AND staff_id=$2', [staff.propertyId, staff.userId]);
    tx.query('DELETE FROM main.staff WHERE property_id=$1 AND user_id=$2', [staff.propertyId, staff.userId]);
    tx.query(`INSERT INTO main.audit_events(id,property_id,permit_id,actor,action,details,created_at)
      VALUES($1,$2,NULL,'owner','staff_removed',$3,$4)`, [crypto.randomUUID(), staff.propertyId, JSON.stringify({ userId: staff.userId, email: normalized }), tx.now]);
  }
  return [...new Set(rows.map(staff => staff.propertyName))];
}
export function addProperty(tx: Tx, input: { slug: string; name: string; timezone: string; logo?: { bytes: Buffer; type: string } }): 'created' | 'unchanged' {
  const added = tx.query(`INSERT INTO main.properties(slug,name,timezone,logo,logo_type,created_at) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(slug) DO NOTHING RETURNING id`, [input.slug, input.name.trim(), input.timezone, input.logo?.bytes ?? null, input.logo?.type ?? null, tx.now]);
  if (added.length) return 'created';
  if (input.logo) {
    tx.query('UPDATE main.properties SET logo=$2,logo_type=$3 WHERE slug=$1', [input.slug, input.logo.bytes, input.logo.type]);
    return 'unchanged';
  }
  const [property] = tx.query<{ name: string; timezone: string }>('SELECT name,timezone FROM main.properties WHERE slug=$1', [input.slug]);
  if (property?.name === input.name.trim() && property.timezone === input.timezone) return 'unchanged';
  throw new Error(`A property with slug "${input.slug}" already exists with different details.`);
}
