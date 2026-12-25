import "server-only";
import { query } from "../db";
import type { Settings, SettingsInput } from "../types";
import { settingsSchema } from "../validation";
import { AppError } from "./errors";

// The property's name lives on properties; settings carry everything else about the lot.
export type LotSettings = Settings & { lotDirections: string; replyTo: string | null };
export type LotSettingsInput = SettingsInput & { lotDirections?: string; replyTo?: string | null };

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
  const lotDirections = (input.lotDirections ?? "").trim();
  if (lotDirections.length > 500) throw new AppError("invalid_settings", "Keep directions to 500 characters or fewer.");
  if ([s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.reminderMinutes, ...s.hourlyDurations,
    ...s.overnightDurations].some((value) => value > 2_147_483_647)) {
    throw new AppError("invalid_settings", "Settings contain a number outside the supported range.");
  }
  // One statement, so the time zone and the lot settings change together or not at all.
  // The property name is not staff's to change; only the owner's property:add script sets it.
  const [settings] = await query<LotSettings>(`
    WITH property AS (
      UPDATE properties SET timezone=$9 WHERE id=current_property_id()
        AND EXISTS (SELECT 1 FROM settings WHERE property_id=current_property_id()) RETURNING name
    ), lot AS (
      UPDATE settings SET capacity=$1, hourly_rate_cents=$2, nightly_rate_cents=$3,
        hourly_enabled=$4, overnight_enabled=$5, hourly_durations=$6, overnight_durations=$7,
        checkout_time=$8, timezone=$9, reminder_minutes=$10, notify_expiring=$11, notify_expired=$12,
        lot_directions=$14, reply_to=$15
      WHERE property_id=current_property_id() RETURNING *
    ), audit AS (
      INSERT INTO audit_events(permit_id,actor,action,details)
      SELECT NULL,$13,'settings_saved','{}'::jsonb FROM lot
    )
    SELECT lot.*, property.name AS property_name FROM lot, property
  `, [s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.hourlyEnabled,
    s.overnightEnabled, s.hourlyDurations, s.overnightDurations, s.checkoutTime, s.timezone,
    s.reminderMinutes, s.notifyExpiring, s.notifyExpired, staffId, lotDirections, s.replyTo]);
  if (!settings) throw new AppError("configuration_error", "Parking settings are missing.");
  return settings;
}
