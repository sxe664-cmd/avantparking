import { describe, expect, it, vi } from "vitest";
import {
  cancelSchema, extensionSchema, mailAccountSchema, normalizePlate, refundSchema, registrationSchema,
  settingsSchema, staffCreateSchema, staffExtendSchema, vehicleUpdateSchema,
} from "../../lib/validation";

it.each([undefined, "", "call me", "12345"])("rejects an invalid guest phone number (%s)", (phone) => {
  const result = registrationSchema.safeParse({ ...registration, phone });
  expect(result.error?.flatten().fieldErrors.phone).toEqual([expect.stringMatching(/phone number/i)]);
});

// Brevo SMTP keys are long. The exact text does not matter here.
const longKey = "k".repeat(100);
const registrationFields = {
  room: "101", plate: " ab-123 ", email: "guest@example.com", mode: "hourly", quantity: 120,
};
const registration = { ...registrationFields, make: "Toyota", phone: "+1 (202) 555-0123" };
const settings = {
  propertyName: "Avant", capacity: 20, hourlyRateCents: 375, nightlyRateCents: 2500,
  hourlyEnabled: true, overnightEnabled: true, hourlyDurations: [1, 2], overnightDurations: [1, 2],
  checkoutTime: "11:00", timezone: "America/New_York", reminderMinutes: 30,
  notifyExpiring: true, notifyExpired: true,
};

const schemaCases = [
  ["registration", registrationSchema, registration],
  ["extension", extensionSchema, { mode: "hourly", quantity: 120 }],
  ["staff create", staffCreateSchema, { ...registrationFields, source: "manual", amountCents: 100 }],
  ["vehicle update", vehicleUpdateSchema, { plate: "AB123", make: "Ford", color: "Blue" }],
  ["staff extend", staffExtendSchema, {
    expectedEndsAt: "2027-03-14T15:00:00Z", newEndsAt: "2027-03-15T15:00:00Z", amountCents: 0, note: "Courtesy",
  }],
  ["cancel", cancelSchema, { reason: "Guest request" }],
  ["refund", refundSchema, { amountCents: 100, reason: "Duplicate" }],
  ["settings", settingsSchema, settings],
  ["mail account", mailAccountSchema, {
    login: "smtp-login", address: "parking@example.com", senderName: "Parking", smtpKey: longKey,
  }],
] as const;

describe("plain-English validation feedback", () => {
  it.each(schemaCases)("covers empty and garbage input for %s", (_name, schema, valid) => {
    const fields = { ...valid, ...("plate" in valid ? { make: "Ford", color: "Blue" } : {}) };
    expect(schema.safeParse(fields).success).toBe(true);
    for (const field of Object.keys(fields)) {
      for (const value of [undefined, null, "", " ", "!".repeat(1100), {}, [], [0, NaN, "bad"], true, NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const result = schema.safeParse({ ...fields, [field]: value });
        if (value === null || typeof value === "object" && !Array.isArray(value) || typeof value === "number" && Number.isNaN(value)) {
          expect(result.success, `${_name}.${field}: rejects invalid types`).toBe(false);
        }
        if (result.success) continue;
        const messages = result.error.issues.map((issue) => issue.message);
        for (const message of messages) {
          expect(message, `${_name}.${field}: ${String(value)}`).not.toMatch(/Too small|Too big|Invalid input|expected |received /);
        }
        const paths = result.error.issues.map((issue) => issue.path[0]);
        expect(new Set(paths).size, `${_name}.${field}: one message per field`).toBe(paths.length);
      }
    }
    for (const input of [{}, undefined, null, "", "garbage", [], NaN]) {
      const result = schema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success) {
        for (const issue of result.error.issues) {
          expect(issue.message).not.toMatch(/Too small|Too big|Invalid input|expected |received /);
        }
      }
    }
  });

  it("shows only the required message for an empty normalized plate", () => {
    const result = registrationSchema.safeParse({ ...registration, plate: " - " });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.flatten().fieldErrors.plate).toEqual(["Enter a license plate"]);
    }
  });
});

describe("mail account validation", () => {
  const account = { login: "smtp-login", address: "parking@example.com", senderName: "Parking" };
  it("accepts a long Brevo SMTP key and treats a blank password as omitted", () => {
    expect(mailAccountSchema.parse({ ...account, smtpKey: longKey }).smtpKey)
      .toBe(longKey);
    expect(mailAccountSchema.parse({ ...account, smtpKey: " " }).smtpKey).toBeUndefined();
    expect(mailAccountSchema.parse(account).smtpKey).toBeUndefined();
  });
  it.each([
    { address: "not an email" }, { senderName: "Parking\nBcc: another@example.com" }, { senderName: "\rParking" },
    { senderName: "x".repeat(81) }, { smtpKey: "x".repeat(1025) }, { smtpKey: "invalid key" }, { login: "invalid login" },
  ])("rejects invalid mail account fields %j", (change) => {
    expect(mailAccountSchema.safeParse({ ...account, ...change }).success).toBe(false);
  });
});

describe("registration and staff validation", () => {
  it("requires staff extensions to end in the future with a form field message", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-08T15:00:00Z"));
    try {
      const input = { expectedEndsAt: "2026-12-08T13:00:00Z", amountCents: 500, note: "Desk extension" };
      for (const newEndsAt of ["2026-12-08T14:00:00Z", "2026-12-08T15:00:00Z"]) {
        expect(staffExtendSchema.safeParse({ ...input, newEndsAt }).error?.flatten().fieldErrors.newEndsAt)
          .toEqual(["New end time must be in the future"]);
      }
      expect(staffExtendSchema.safeParse({ ...input, newEndsAt: "2026-12-08T15:00:01Z" }).success).toBe(true);
    } finally { clock.mockRestore(); }
  });
  it("normalizes plates for registration and vehicle corrections", () => {
    expect(normalizePlate(" ab-12 3\t")).toBe("AB123");
    expect(registrationSchema.parse(registration).plate).toBe("AB123");
    expect(vehicleUpdateSchema.parse({ plate: "ab-123" }).plate).toBe("AB123");
  });
  it("requires guest plate and make and accepts omitted or blank room and color", () => {
    const required = { plate: "ABC1234", make: "Toyota", email: "guest@example.com", phone: "2025550123", mode: "hourly", quantity: 60 };
    expect(registrationSchema.safeParse(required).success).toBe(true);
    expect(registrationSchema.safeParse({ ...required, room: " ", color: " " }).success).toBe(true);
    expect(registrationSchema.safeParse({ ...required, make: undefined }).success).toBe(false);
    expect(registrationSchema.safeParse({ ...required, plate: undefined }).success).toBe(false);
  });
  it.each([[" a- ", false], [" a-1 ", true], [" abcd-1234 ", true], [" abcd-12345 ", false]])(
    "validates normalized plate length for %s across guest and staff writes", (plate, accepted) => {
      const input = { ...registration, plate };
      expect(registrationSchema.safeParse(input).success).toBe(accepted);
      expect(staffCreateSchema.safeParse({ ...input, source: "manual", amountCents: 0 }).success).toBe(accepted);
      expect(vehicleUpdateSchema.safeParse({ plate }).success).toBe(accepted);
    },
  );
  it.each([
    { make: " " }, { plate: " - " }, { plate: "AB!123" }, { email: "invalid" },
    { mode: "daily" }, { quantity: 0 }, { quantity: 1.5 }, { quantity: 45 }, { quantity: 59 }, { quantity: 61 },
  ])("rejects invalid guest fields %j", (change) => {
    expect(registrationSchema.safeParse({ ...registration, ...change }).success).toBe(false);
  });
  it("requires a positive integer duration for extensions", () => {
    expect(extensionSchema.safeParse({ mode: "overnight", quantity: 2 }).success).toBe(true);
    expect(extensionSchema.safeParse({ mode: "hourly", quantity: 0 }).success).toBe(false);
  });
  it("accepts hourly extensions only from one hour in 15-minute steps", () => {
    for (const quantity of [45, 59, 61]) expect(extensionSchema.safeParse({ mode: "hourly", quantity }).success).toBe(false);
    for (const quantity of [60, 75]) expect(extensionSchema.safeParse({ mode: "hourly", quantity }).success).toBe(true);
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
  it.each([
    { hourlyRateCents: 49 }, { nightlyRateCents: 0 },
    { hourlyRateCents: 49, hourlyDurations: [3, 2] },
  ])("rejects enabled stays below the card minimum %j", (change) => {
    const result = settingsSchema.safeParse({ ...settings, ...change });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((issue) => issue.message.includes("at least $0.50"))).toBe(true);
  });
  it("accepts exactly 50 cents for the shortest duration and ignores disabled rates", () => {
    expect(settingsSchema.safeParse({ ...settings, hourlyRateCents: 50, hourlyDurations: [24, 2], nightlyRateCents: 50 }).success).toBe(true);
    expect(settingsSchema.safeParse({ ...settings, hourlyEnabled: false, hourlyRateCents: 0 }).success).toBe(true);
    expect(settingsSchema.safeParse({ ...settings, overnightEnabled: false, nightlyRateCents: 0 }).success).toBe(true);
  });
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
    { hourlyDurations: [] }, { overnightDurations: [] }, { hourlyDurations: [0] }, { hourlyDurations: [2, 25] },
    { nightlyRateCents: 10.5 }, { hourlyRateCents: -1 }, { capacity: 1.5 },
  ])("rejects invalid settings %j", (change) => {
    expect(settingsSchema.safeParse({ ...settings, ...change }).success).toBe(false);
  });
  it("allows empty durations when the corresponding mode is disabled", () => {
    expect(settingsSchema.safeParse({ ...settings, hourlyEnabled: false, hourlyDurations: [] }).success).toBe(true);
  });
});
