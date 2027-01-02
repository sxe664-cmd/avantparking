import "server-only";
import { transaction } from "../sqlite";
import { saveSettings } from "./property-records";
import type { Settings, SettingsInput } from "../types";
import { settingsSchema } from "../validation";
import { AppError } from "./errors";

const settingsColumns = `s.id, s.capacity, s.hourly_rate_cents, s.nightly_rate_cents,
  s.hourly_enabled, s.overnight_enabled, s.hourly_max_hours, s.overnight_durations,
  s.timezone, s.reminder_minutes, s.notify_expiring, s.notify_expired`;

export async function getSettings(): Promise<Settings> {
  const [settings] = transaction(tx => tx.query<Settings>(`SELECT ${settingsColumns}, p.name AS property_name FROM settings s
    JOIN properties p ON p.id=s.property_id`));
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
  // One transaction, so the time zone and the lot settings change together or not at all.
  // The property name is not staff's to change; only the owner's property:add script sets it.
  return transaction(tx => saveSettings(tx, s, staffId));
}
