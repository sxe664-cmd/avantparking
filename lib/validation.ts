import { z } from "zod";
import { HOURLY_MIN_MINUTES, HOURLY_STEP_MINUTES } from "./pricing";

export const PLATE_MIN = 2;
export const PLATE_MAX = 8;

export const passwordValidationMessages = {
  missing: "Enter a new password.",
  short: "Use at least 8 characters for your new password.",
  long: "Use 72 characters or fewer for your new password.",
  confirm: "Confirm your new password.",
  mismatch: "The new passwords do not match.",
};

export const newPassword = z.object({
  password: z.string({ error: passwordValidationMessages.missing })
    .min(8, passwordValidationMessages.short)
    .max(72, passwordValidationMessages.long),
  confirmPassword: z.string({ error: passwordValidationMessages.confirm }),
}).refine(({ password, confirmPassword }) => password === confirmPassword, {
  message: passwordValidationMessages.mismatch,
  path: ["confirmPassword"],
});

export const recoveryToken = z.string().trim().min(1).max(512);

export function normalizePlate(plate: string): string {
  return plate.toUpperCase().replace(/[\s-]/g, "");
}

function wholeNumber(label: string, minimum = 0) {
  return z.number({ error: `Enter ${label} as a number` })
    .min(minimum, { error: `${label} must be ${minimum} or more`, abort: true })
    .max(Number.MAX_SAFE_INTEGER, { error: `${label} is too large`, abort: true })
    .int({ error: `Enter ${label} as a whole number` });
}

function text(label: string, maximum: number) {
  return z.string({ error: `Enter ${label}` }).pipe(z.string().trim()
    .min(1, { error: `Enter ${label}`, abort: true })
    .max(maximum, { error: `Keep ${label} to ${maximum} characters or fewer`, abort: true }));
}

const cents = wholeNumber("the amount in cents");
const quantity = wholeNumber("the duration", 1);
const mode = z.enum(["hourly", "overnight"], { error: "Choose hourly or overnight parking" });
const plate = z.string({ error: "Enter a license plate" }).transform(normalizePlate)
  .pipe(text("a license plate", PLATE_MAX)).pipe(z.string()
    .min(PLATE_MIN, { error: `Use at least ${PLATE_MIN} characters for the license plate`, abort: true })
    .regex(/^[A-Z0-9]+$/, "Use letters and numbers only"));
const validDuration = (value: { mode: z.infer<typeof mode>; quantity: number }) => value.mode !== "hourly"
  || (value.quantity >= HOURLY_MIN_MINUTES && value.quantity % HOURLY_STEP_MINUTES === 0);
const durationIssue = {
  message: "Choose at least 1 hour, in 15-minute increments", path: ["quantity"],
};
const optionalText = (label: string, maximum = 80) => z.string({ error: `Enter ${label} as text` }).pipe(z.string().trim()
  .max(maximum, { error: `Keep ${label} to ${maximum} characters or fewer`, abort: true })).optional();
const reason = text("a reason", 1000);
const dateTime = (label: string) => z.string({ error: `Enter ${label}` }).pipe(z.string()
  .min(1, { error: `Enter ${label}`, abort: true })
  .datetime({ offset: true, error: `Enter ${label} as a date and time with a time zone`, abort: true }));
const durations = (label: string) => z.array(z.unknown(), { error: `Choose ${label} durations` })
  .refine((values) => values.every((value) => quantity.safeParse(value).success), {
    error: `Use positive whole numbers up to ${Number.MAX_SAFE_INTEGER} for ${label} durations`, abort: true,
  }).pipe(z.array(quantity));

const registrationFields = z.object({
  room: text("a room number", 30),
  plate,
  make: optionalText("the vehicle make"),
  color: optionalText("the vehicle color"),
  email: text("an email address", 254).pipe(z.string().email({ error: "Enter a valid email address", abort: true })),
  mode,
  quantity,
}, { error: "Complete the registration form" });

export const registrationSchema = registrationFields.extend({
  room: optionalText("the room number", 30),
  make: text("a vehicle make", 80),
  phone: text("a phone number", 40)
    .transform((value) => value.replace(/[\s().-]/g, ""))
    .pipe(z.string().regex(/^\+?\d{7,15}$/, "Enter a valid phone number")),
}).refine(validDuration, durationIssue);

export const extensionSchema = z.object({ quantity, mode }, { error: "Choose parking and duration" })
  .refine(validDuration, durationIssue);
export const staffCreateSchema = registrationFields.extend({
  source: z.enum(["manual", "complimentary"], { error: "Choose manual or complimentary parking" }),
  amountCents: cents,
}).refine(validDuration, durationIssue).refine((value) => value.source !== "complimentary" || value.amountCents === 0, {
  message: "Complimentary permits must have a zero amount", path: ["amountCents"],
});
export const vehicleUpdateSchema = z.object({ plate, make: optionalText("the vehicle make"), color: optionalText("the vehicle color") }, { error: "Enter the vehicle details" });
export const staffExtendSchema = z.object({
  newEndsAt: dateTime("the new end time"),
  expectedEndsAt: dateTime("the current end time"),
  amountCents: cents,
  note: text("an extension note", 1000),
}, { error: "Complete the extension form" }).refine((value) => Date.parse(value.newEndsAt) > Date.parse(value.expectedEndsAt), {
  message: "New end time must be later than the current end time", path: ["newEndsAt"],
  abort: true,
}).refine((value) => Date.parse(value.newEndsAt) > Date.now(), {
  message: "New end time must be in the future", path: ["newEndsAt"],
});
export const cancelSchema = z.object({ reason }, { error: "Enter a cancellation reason" });
export const refundSchema = z.object({ amountCents: wholeNumber("the refund in cents", 1), reason }, { error: "Enter a refund amount and reason" });

export const mailAccountSchema = z.object({
  login: text("the Brevo SMTP login", 254)
    .refine((value) => !/\s/.test(value), "Enter the Brevo SMTP login without spaces"),
  address: text("the sender email", 254)
    .pipe(z.email({ error: "Enter a valid sender email address" })),
  senderName: z.string({ error: "Enter a sender name" })
    .refine((value) => !/[\r\n]/.test(value), { error: "Enter the sender name on one line", abort: true })
    .pipe(text("a sender name", 80)),
  smtpKey: z.string({ error: "Enter the Brevo SMTP key" }).trim()
    .max(1024, { error: "Keep the Brevo SMTP key to 1024 characters or fewer", abort: true })
    .refine((value) => !/\s/.test(value), "Enter the Brevo SMTP key without spaces")
    .transform((value) => value || undefined)
    .optional(),
}, { error: "Complete the mail account settings" });

export const settingsSchema = z.object({
  propertyName: text("a property name", 160),
  capacity: wholeNumber("the capacity"),
  hourlyRateCents: wholeNumber("the hourly rate in cents"),
  nightlyRateCents: wholeNumber("the nightly rate in cents"),
  hourlyEnabled: z.boolean({ error: "Choose whether hourly parking is enabled" }),
  overnightEnabled: z.boolean({ error: "Choose whether overnight parking is enabled" }),
  hourlyDurations: durations("hourly").refine((values) => values.every((value) => value <= 24), {
    message: "The longest hourly stay must be 24 hours or less",
  }),
  overnightDurations: durations("overnight"),
  checkoutTime: z.string({ error: "Enter a checkout time" }).pipe(z.string()
    .min(1, { error: "Enter a checkout time", abort: true })
    .regex(/^(?:0[6-9]|1\d|2[0-3]):[0-5]\d(?::00)?$/, "Use a checkout time between 06:00 and 23:59")),
  timezone: z.string({ error: "Choose a time zone" }).pipe(z.string()
    .min(1, { error: "Choose a time zone", abort: true }).refine((value) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
    catch { return false; }
  }, "Choose a valid time zone, such as America/New_York")),
  reminderMinutes: wholeNumber("the reminder minutes"),
  notifyExpiring: z.boolean({ error: "Choose whether to send expiring reminders" }),
  notifyExpired: z.boolean({ error: "Choose whether to send expired reminders" }),
}, { error: "Complete the parking settings" }).superRefine((value, context) => {
  if (!value.hourlyEnabled && !value.overnightEnabled) {
    context.addIssue({ code: "custom", message: "Enable at least one parking mode", path: ["hourlyEnabled"] });
  }
  if (value.hourlyEnabled && !value.hourlyDurations.length) {
    context.addIssue({ code: "custom", message: "Choose at least one hourly duration", path: ["hourlyDurations"] });
  }
  if (value.overnightEnabled && !value.overnightDurations.length) {
    context.addIssue({ code: "custom", message: "Choose at least one overnight duration", path: ["overnightDurations"] });
  }
  if (value.hourlyEnabled && value.hourlyRateCents < 50) {
    context.addIssue({ code: "custom", message: "The 1-hour minimum stay must cost at least $0.50 for card payment", path: ["hourlyRateCents"] });
  }
  if (value.overnightEnabled && value.overnightDurations.length && value.nightlyRateCents * Math.min(...value.overnightDurations) < 50) {
    context.addIssue({ code: "custom", message: "The shortest overnight stay must cost at least $0.50 for card payment", path: ["nightlyRateCents"] });
  }
});
