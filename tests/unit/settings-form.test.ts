import { expect, it } from "vitest";
import { parseSettingsForm } from "../../app/staff/(app)/settings/form-data";

function parseSettings(overrides: Record<string, string> = {}) {
  const form = new FormData();
  for (const [field, value] of Object.entries({
    propertyName: "Avant",
    capacity: "20",
    timezone: "America/New_York",
    hourlyRateCents: "4.00",
    nightlyRateCents: "25.00",
    hourlyEnabled: "on",
    overnightEnabled: "on",
    hourlyMaxHours: "3",
    overnightDurations: "3, 2",
    reminderMinutes: "30",
    ...overrides,
  })) form.set(field, value);
  return parseSettingsForm(form);
}

it.each([
  ["hourlyRateCents", "1000000", "Enter $1,000 or less per hour."],
  ["nightlyRateCents", "1000.01", "Enter $1,000 or less per night."],
  ["overnightDurations", "2, 100000001", "Enter durations of 365 nights or less."],
  ["hourlyRateCents", "0.49", "The 1-hour minimum stay must cost at least $0.50 for card payment"],
  ["nightlyRateCents", "0.24", "The shortest overnight stay must cost at least $0.50 for card payment"],
])("rejects %s = %s with a field message", (field, value, message) => {
  expect(parseSettings({ [field]: value })).toEqual({ success: false, fieldErrors: { [field]: [message] } });
});

it("accepts the rate and duration caps and the exact card minimum", () => {
  expect(parseSettings({ hourlyRateCents: "1000", nightlyRateCents: "1000", overnightDurations: "365" }).success).toBe(true);
  expect(parseSettings({ hourlyRateCents: "0.50", nightlyRateCents: "0.25" }).success).toBe(true);
});

it("preserves existing saves for disabled modes", () => {
  expect(parseSettings({ hourlyEnabled: "", hourlyRateCents: "0" }).success).toBe(true);
  expect(parseSettings({ hourlyEnabled: "", hourlyRateCents: "1000000" }).success).toBe(true);
  expect(parseSettings({ overnightEnabled: "", nightlyRateCents: "0", overnightDurations: "100000001" }).success).toBe(true);
  expect(parseSettings({ overnightEnabled: "", nightlyRateCents: "1000.01" }).success).toBe(true);
});

it("ignores removed settings fields", () => {
  const result = parseSettings({ lotDirections: "x".repeat(501), replyTo: "invalid" });
  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.data).not.toHaveProperty("lotDirections");
    expect(result.data).not.toHaveProperty("replyTo");
  }
});

it("ignores a submitted overnight checkout time", () => {
  const expected = parseSettings();
  expect(expected.success).toBe(true);
  expect(parseSettings({ checkoutTime: "12:00" })).toEqual(expected);
});
