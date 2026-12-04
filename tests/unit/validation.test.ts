import { describe, expect, it } from "vitest";
import {
  cancelSchema, extensionSchema, normalizePlate, refundSchema, registrationSchema,
  settingsSchema, staffCreateSchema, staffExtendSchema, vehicleUpdateSchema,
} from "../../lib/validation";

const registration = {
  room: "101", plate: " ab-123 ", email: "guest@example.com", mode: "hourly", quantity: 2,
};
const settings = {
  propertyName: "Avant", capacity: 20, hourlyRateCents: 375, nightlyRateCents: 2500,
  hourlyEnabled: true, overnightEnabled: true, hourlyDurations: [1, 2], overnightDurations: [1, 2],
  checkoutTime: "11:00", timezone: "America/New_York", reminderMinutes: 30,
  notifyExpiring: true, notifyExpired: true,
};

describe("registration and staff validation", () => {
  it("normalizes plates for registration and vehicle corrections", () => {
    expect(normalizePlate(" ab-12 3\t")).toBe("AB123");
    expect(registrationSchema.parse(registration).plate).toBe("AB123");
    expect(vehicleUpdateSchema.parse({ plate: "ab-123" }).plate).toBe("AB123");
  });
  it.each([
    { room: " " }, { plate: " - " }, { plate: "AB!123" }, { email: "invalid" },
    { mode: "daily" }, { quantity: 0 }, { quantity: 1.5 },
  ])("rejects invalid guest fields %j", (change) => {
    expect(registrationSchema.safeParse({ ...registration, ...change }).success).toBe(false);
  });
  it("requires a positive integer duration for extensions", () => {
    expect(extensionSchema.safeParse({ mode: "overnight", quantity: 2 }).success).toBe(true);
    expect(extensionSchema.safeParse({ mode: "hourly", quantity: 0 }).success).toBe(false);
  });
  it("requires zero cents for complimentary permits", () => {
    expect(staffCreateSchema.safeParse({ ...registration, source: "complimentary", amountCents: 0 }).success).toBe(true);
    expect(staffCreateSchema.safeParse({ ...registration, source: "complimentary", amountCents: 100 }).success).toBe(false);
    expect(staffCreateSchema.safeParse({ ...registration, source: "manual", amountCents: 100 }).success).toBe(true);
  });
  it("requires an extension to move the end forward", () => {
    const input = { expectedEndsAt: "2027-03-14T15:00:00Z", newEndsAt: "2027-03-15T15:00:00Z", amountCents: 0, note: "Courtesy" };
    expect(staffExtendSchema.safeParse(input).success).toBe(true);
    expect(staffExtendSchema.safeParse({ ...input, newEndsAt: input.expectedEndsAt }).success).toBe(false);
  });
  it("requires reasons and positive integer refunds", () => {
    expect(cancelSchema.safeParse({ reason: "Guest request" }).success).toBe(true);
    expect(cancelSchema.safeParse({ reason: " " }).success).toBe(false);
    expect(refundSchema.safeParse({ reason: "Duplicate", amountCents: 100 }).success).toBe(true);
    expect(refundSchema.safeParse({ reason: "Duplicate", amountCents: 0 }).success).toBe(false);
    expect(refundSchema.safeParse({ reason: "Duplicate", amountCents: 1.5 }).success).toBe(false);
  });
});

describe("settings validation", () => {
  it("accepts valid settings and the UTC timezone", () => {
    expect(settingsSchema.safeParse(settings).success).toBe(true);
    expect(settingsSchema.safeParse({ ...settings, timezone: "UTC" }).success).toBe(true);
  });
  it.each(["06:00", "23:59", "06:00:00"])("accepts checkout %s", (checkoutTime) => {
    expect(settingsSchema.safeParse({ ...settings, checkoutTime }).success).toBe(true);
  });
  it.each(["05:59", "24:00", "23:60", "6:00", "06:00:01"])("rejects checkout %s", (checkoutTime) => {
    expect(settingsSchema.safeParse({ ...settings, checkoutTime }).success).toBe(false);
  });
  it.each([
    { timezone: "Not/A_Zone" }, { hourlyEnabled: false, overnightEnabled: false },
    { hourlyDurations: [] }, { overnightDurations: [] }, { hourlyDurations: [0] },
    { nightlyRateCents: 10.5 }, { hourlyRateCents: -1 }, { capacity: 1.5 },
  ])("rejects invalid settings %j", (change) => {
    expect(settingsSchema.safeParse({ ...settings, ...change }).success).toBe(false);
  });
  it("allows empty durations when the corresponding mode is disabled", () => {
    expect(settingsSchema.safeParse({ ...settings, hourlyEnabled: false, hourlyDurations: [] }).success).toBe(true);
  });
});
