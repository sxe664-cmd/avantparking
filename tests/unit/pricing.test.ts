import { describe, expect, it } from "vitest";
import { formatDuration } from "../../lib/format";
import { quote } from "../../lib/pricing";
import type { Settings } from "../../lib/types";

export const settings: Settings = {
  id: 1, propertyName: "Avant", capacity: 20,
  hourlyRateCents: 375, nightlyRateCents: 2500,
  hourlyEnabled: true, overnightEnabled: true,
  hourlyMaxHours: 3, overnightDurations: [1, 2, 3],
  checkoutTime: "11:00", timezone: "America/New_York",
  reminderMinutes: 30, notifyExpiring: true, notifyExpired: true,
};

describe("quote", () => {
  it("floors minutes and bills elapsed hours through spring DST", () => {
    expect(quote(settings, "hourly", 120, "2027-03-14T06:30:59.999Z")).toEqual({
      startsAt: "2027-03-14T06:30:00.000Z",
      endsAt: "2027-03-14T08:30:00.000Z",
      unitRateCents: 375, amountCents: 750,
    });
  });

  it.each([
    ["2027-03-14T09:59:59Z", "2027-03-14T15:00:00.000Z"],
    ["2027-03-14T10:00:00Z", "2027-03-15T15:00:00.000Z"],
    ["2027-03-14T10:01:00Z", "2027-03-15T15:00:00.000Z"],
  ])("uses the 06:00 overnight boundary for %s", (start, expectedEnd) => {
    expect(quote(settings, "overnight", 1, start).endsAt).toBe(expectedEnd);
  });

  it("keeps checkout at 11 local across spring DST over multiple nights", () => {
    expect(quote(settings, "overnight", 2, "2027-03-13T17:00:00Z")).toEqual({
      startsAt: "2027-03-13T17:00:00.000Z",
      endsAt: "2027-03-15T15:00:00.000Z",
      unitRateCents: 2500, amountCents: 5000,
    });
  });

  it.each([
    ["2027-03-13T10:00:59Z", "2027-03-13T11:00:00.000Z"],
    ["2027-03-13T10:01:00Z", "2027-03-14T10:00:00.000Z"],
    ["2027-03-13T10:59:00Z", "2027-03-14T10:00:00.000Z"],
    ["2027-03-14T08:59:00Z", "2027-03-14T10:00:00.000Z"],
  ])("guarantees at least 60 elapsed minutes with 06:00 checkout for %s", (start, endsAt) => {
    expect(quote({ ...settings, checkoutTime: "06:00" }, "overnight", 1, start))
      .toMatchObject({ endsAt, unitRateCents: 2500, amountCents: 2500 });
  });

  it("uses the previous calendar date before 06:00 across DST", () => {
    expect(quote(settings, "overnight", 2, "2027-03-13T10:59:00Z").endsAt)
      .toBe("2027-03-14T15:00:00.000Z");
  });

  it("accepts database time values with seconds", () => {
    expect(quote({ ...settings, checkoutTime: "11:00:00" }, "overnight", 1, "2027-03-14T09:00:00Z").endsAt)
      .toBe("2027-03-14T15:00:00.000Z");
  });

  it.each(["hourly", "overnight"] as const)("rejects disabled %s", (mode) => {
    expect(() => quote({ ...settings, hourlyEnabled: false, overnightEnabled: false }, mode, 1, new Date()))
      .toThrow(RangeError);
  });

  it.each([0, -1, 45, 59, 61, 75.5, 195, NaN])("rejects invalid hourly minutes %s", (quantity) => {
    expect(() => quote(settings, "hourly", quantity, "2027-03-14T06:00:00Z")).toThrow(RangeError);
  });

  it.each([
    [60, 300, 300, "07:00"], [75, 300, 375, "07:15"],
    [180, 300, 900, "09:00"], [90, 301, 452, "07:30"],
  ])("quotes %i minutes at %i cents per hour", (minutes, hourlyRateCents, amountCents, end) => {
    expect(quote({ ...settings, hourlyMaxHours: 3, hourlyRateCents }, "hourly", minutes, "2027-03-14T06:00:00Z"))
      .toMatchObject({ amountCents, unitRateCents: hourlyRateCents, endsAt: `2027-03-14T${end}:00.000Z` });
  });

  it.each([
    [60, "hourly", "1 hour"], [75, "hourly", "1 hour 15 minutes"],
    [120, "hourly", "2 hours"], [1, "overnight", "1 night"], [2, "overnight", "2 nights"],
  ] as const)("formats %i %s units as %s", (quantity, mode, label) => {
    expect(formatDuration(quantity, mode)).toBe(label);
  });

  it("uses current rates when quoting an extension from the previous end", () => {
    expect(quote({ ...settings, hourlyRateCents: 500 }, "hourly", 60, "2027-03-14T08:30:00Z"))
      .toEqual({ startsAt: "2027-03-14T08:30:00.000Z", endsAt: "2027-03-14T09:30:00.000Z", unitRateCents: 500, amountCents: 500 });
  });

  it("rejects invalid dates", () => {
    expect(() => quote(settings, "hourly", 60, "invalid")).toThrow(RangeError);
  });
});

it.each([1, 5, 24])("accepts every 15-minute step through a %i-hour maximum and rejects above it", hourlyMaxHours => {
  for (let minutes=60;minutes<=hourlyMaxHours*60;minutes+=15) {
    expect(() => quote({...settings,hourlyMaxHours},"hourly",minutes,"2027-03-14T06:00:00Z")).not.toThrow();
  }
  expect(() => quote({...settings,hourlyMaxHours},"hourly",hourlyMaxHours*60+15,"2027-03-14T06:00:00Z")).toThrow(RangeError);
});
