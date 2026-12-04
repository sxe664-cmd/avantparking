import { z } from "zod";

export function normalizePlate(plate: string): string {
  return plate.toUpperCase().replace(/[\s-]/g, "");
}

const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const quantity = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const mode = z.enum(["hourly", "overnight"]);
const plate = z.string().transform(normalizePlate).pipe(z.string().min(1).max(20).regex(/^[A-Z0-9]+$/, "Use letters and numbers only"));
const optionalVehicleText = z.string().trim().max(80).optional();
const reason = z.string().trim().min(1).max(1000);

export const registrationSchema = z.object({
  room: z.string().trim().min(1).max(30),
  plate,
  make: optionalVehicleText,
  color: optionalVehicleText,
  email: z.string().trim().email().max(254),
  mode,
  quantity,
});

export const extensionSchema = z.object({ quantity, mode });
export const staffCreateSchema = registrationSchema.extend({
  source: z.enum(["manual", "complimentary"]),
  amountCents: cents,
}).refine((value) => value.source !== "complimentary" || value.amountCents === 0, {
  message: "Complimentary permits must have a zero amount", path: ["amountCents"],
});
export const vehicleUpdateSchema = z.object({ plate, make: optionalVehicleText, color: optionalVehicleText });
export const staffExtendSchema = z.object({
  newEndsAt: z.string().datetime({ offset: true }),
  expectedEndsAt: z.string().datetime({ offset: true }),
  amountCents: cents,
  note: reason,
}).refine((value) => Date.parse(value.newEndsAt) > Date.parse(value.expectedEndsAt), {
  message: "New end time must be later than the current end time", path: ["newEndsAt"],
});
export const cancelSchema = z.object({ reason });
export const refundSchema = z.object({ amountCents: cents.positive(), reason });

export const settingsSchema = z.object({
  propertyName: z.string().trim().min(1).max(160),
  capacity: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  hourlyRateCents: cents,
  nightlyRateCents: cents,
  hourlyEnabled: z.boolean(),
  overnightEnabled: z.boolean(),
  hourlyDurations: z.array(quantity),
  overnightDurations: z.array(quantity),
  checkoutTime: z.string().regex(/^(?:0[6-9]|1\d|2[0-3]):[0-5]\d(?::00)?$/, "Checkout must be between 06:00 and 23:59"),
  timezone: z.string().min(1).refine((value) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
    catch { return false; }
  }, "Invalid timezone"),
  reminderMinutes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  notifyExpiring: z.boolean(),
  notifyExpired: z.boolean(),
}).superRefine((value, context) => {
  if (!value.hourlyEnabled && !value.overnightEnabled) {
    context.addIssue({ code: "custom", message: "Enable at least one parking mode", path: ["hourlyEnabled"] });
  }
  if (value.hourlyEnabled && !value.hourlyDurations.length) {
    context.addIssue({ code: "custom", message: "Choose at least one hourly duration", path: ["hourlyDurations"] });
  }
  if (value.overnightEnabled && !value.overnightDurations.length) {
    context.addIssue({ code: "custom", message: "Choose at least one overnight duration", path: ["overnightDurations"] });
  }
});
