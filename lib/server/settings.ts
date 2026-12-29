import "server-only";
import { query } from "../db";
import type { Settings, SettingsInput } from "../types";
import { settingsSchema } from "../validation";
import { AppError } from "./errors";

const settingsColumns = `s.id, s.capacity, s.hourly_rate_cents, s.nightly_rate_cents,
  s.hourly_enabled, s.overnight_enabled, s.hourly_max_hours, s.overnight_durations,
  s.timezone, s.reminder_minutes, s.notify_expiring, s.notify_expired`;

export async function getSettings(): Promise<Settings> {
  const [settings] = await query<Settings>(`SELECT ${settingsColumns}, p.name AS property_name FROM settings s
    JOIN properties p ON p.id=s.property_id WHERE s.property_id=current_property_id()`);
  if (!settings) throw new AppError("configuration_error", "Parking settings are missing.");
  return settings;
}

export async function updateSettings(input: SettingsInput, staffId: string): Promise<Settings> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new AppError("invalid_settings", parsed.error.issues[0].message);
  const s = parsed.data;
  if ([s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.reminderMinutes, s.hourlyMaxHours,
    ...s.overnightDurations].some((value) => value > 2_147_483_647)) {
    throw new AppError("invalid_settings", "Settings contain a number outside the supported range.");
  }
  // One statement, so the time zone and the lot settings change together or not at all.
  // The property name is not staff's to change; only the owner's property:add script sets it.
  const [settings] = await query<Settings>(`
    WITH property AS (
      UPDATE properties SET timezone=$8 WHERE id=current_property_id()
        AND EXISTS (SELECT 1 FROM settings WHERE property_id=current_property_id()) RETURNING name
    ), lot AS (
      UPDATE settings s SET capacity=$1, hourly_rate_cents=$2, nightly_rate_cents=$3,
        hourly_enabled=$4, overnight_enabled=$5, hourly_max_hours=$6, overnight_durations=$7,
        timezone=$8, reminder_minutes=$9, notify_expiring=$10, notify_expired=$11
      WHERE property_id=current_property_id() RETURNING ${settingsColumns}
    ), audit AS (
      INSERT INTO audit_events(permit_id,actor,action,details)
      SELECT NULL,$12,'settings_saved','{}'::jsonb FROM lot
    )
    SELECT lot.*, property.name AS property_name FROM lot, property
  `, [s.capacity, s.hourlyRateCents, s.nightlyRateCents, s.hourlyEnabled,
    s.overnightEnabled, s.hourlyMaxHours, s.overnightDurations, s.timezone,
    s.reminderMinutes, s.notifyExpiring, s.notifyExpired, staffId]);
  if (!settings) throw new AppError("configuration_error", "Parking settings are missing.");
  return settings;
}
