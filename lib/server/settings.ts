import "server-only";
import { query } from "../db";
import type { Settings, SettingsInput } from "../types";
import { settingsSchema } from "../validation";
import { AppError } from "./errors";

// The property's name lives on properties; settings carry everything else about the lot.
export type LotSettings = Settings & { payWithinMinutes: number; lotDirections: string };
export type LotSettingsInput = SettingsInput & { payWithinMinutes?: number; lotDirections?: string };

export async function getSettings(): Promise<LotSettings> {
  const [settings] = await query<LotSettings>(`SELECT s.*, p.name AS property_name FROM settings s
    JOIN properties p ON p.id=s.property_id WHERE s.property_id=current_property_id()`);
  if (!settings) throw new AppError("configuration_error", "Parking settings are missing.");
  return settings;
}

export async function updateSettings(input: LotSettingsInput, staffId: string): Promise<LotSettings> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new AppError("invalid_settings", parsed.error.issues[0].message);
  const s = parsed.data;
  const payWithinMinutes = input.payWithinMinutes ?? 30;
  const lotDirections = (input.lotDirections ?? "").trim();
  if (!Number.isInteger(payWithinMinutes) || payWithinMinutes < 5 || payWithinMinutes > 240) {
    throw new AppError("invalid_settings", "Enter a whole number of minutes from 5 to 240.");
  }
  if (lotDirections.length > 500) throw new AppError("invalid_settings", "Keep directions to 500 characters or fewer.");
  if ([s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.reminderMinutes, ...s.hourlyDurations,
    ...s.overnightDurations].some((value) => value > 2_147_483_647)) {
    throw new AppError("invalid_settings", "Settings contain a number outside the supported range.");
  }
  // One statement, so the name and the lot settings change together or not at all.
  const [settings] = await query<LotSettings>(`
    WITH property AS (
      UPDATE properties SET name=$1, timezone=$10 WHERE id=current_property_id()
        AND EXISTS (SELECT 1 FROM settings WHERE property_id=current_property_id()) RETURNING name
    ), lot AS (
      UPDATE settings SET capacity=$2, hourly_rate_cents=$3, nightly_rate_cents=$4,
        hourly_enabled=$5, overnight_enabled=$6, hourly_durations=$7, overnight_durations=$8,
        checkout_time=$9, timezone=$10, reminder_minutes=$11, notify_expiring=$12, notify_expired=$13,
        pay_within_minutes=$15, lot_directions=$16
      WHERE property_id=current_property_id() RETURNING *
    ), audit AS (
      INSERT INTO audit_events(permit_id,actor,action,details)
      SELECT NULL,$14,'settings_saved','{}'::jsonb FROM lot
    )
    SELECT lot.*, property.name AS property_name FROM lot, property
  `, [s.propertyName, s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.hourlyEnabled,
    s.overnightEnabled, s.hourlyDurations, s.overnightDurations, s.checkoutTime, s.timezone,
    s.reminderMinutes, s.notifyExpiring, s.notifyExpired, staffId, payWithinMinutes, lotDirections]);
  if (!settings) throw new AppError("configuration_error", "Parking settings are missing.");
  return settings;
}
