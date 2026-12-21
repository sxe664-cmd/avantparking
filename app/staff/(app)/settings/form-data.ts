import { z } from "zod";
import { settingsSchema } from "@/lib/validation";

const maxDbInteger = 2_147_483_647;
const maxEnabledRateCents = 100_000;
const maxEnabledNights = 365;

export function wholeNumber(value: string) {
  return /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

export function dollarCents(value: string) {
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) return Number.NaN;
  const [dollars, fraction = ""] = value.split(".");
  return Number(dollars + fraction.padEnd(2, "0"));
}

function durationList(value: string) {
  return value ? value.split(",").map((part) => wholeNumber(part.trim())) : [];
}

export function parseSettingsForm(form: FormData) {
  const read = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value.trim() : "";
  };
  const input = {
    payWithinMinutes: form.has("payWithinMinutes") ? wholeNumber(read("payWithinMinutes")) : 30,
    lotDirections: read("lotDirections"),
    propertyName: read("propertyName"),
    capacity: wholeNumber(read("capacity")),
    timezone: read("timezone"),
    checkoutTime: read("checkoutTime"),
    hourlyRateCents: dollarCents(read("hourlyRateCents")),
    nightlyRateCents: dollarCents(read("nightlyRateCents")),
    hourlyEnabled: read("hourlyEnabled") === "on",
    overnightEnabled: read("overnightEnabled") === "on",
    hourlyDurations: durationList(read("hourlyDurations")),
    overnightDurations: durationList(read("overnightDurations")),
    reminderMinutes: wholeNumber(read("reminderMinutes")),
    notifyExpiring: read("notifyExpiring") === "on",
    notifyExpired: read("notifyExpired") === "on",
  };

  const parsed = settingsSchema.safeParse(input);
  const fieldErrors = parsed.success ? {} : z.flattenError(parsed.error).fieldErrors;
  if (!Number.isInteger(input.payWithinMinutes) || input.payWithinMinutes < 5 || input.payWithinMinutes > 240) {
    Object.assign(fieldErrors, { payWithinMinutes: ["Enter a whole number of minutes from 5 to 240."] });
  }
  if (input.lotDirections.length > 500) Object.assign(fieldErrors, { lotDirections: ["Keep directions to 500 characters or fewer."] });
  const messages: Record<string, string> = {
    propertyName: "Enter a property name of 160 characters or fewer.",
    capacity: "Enter the capacity as a non-negative whole number.",
    hourlyRateCents: "Enter a dollar amount with up to two decimal places.",
    nightlyRateCents: "Enter a dollar amount with up to two decimal places.",
    hourlyDurations: "Enter whole hours from 1 to 24, separated by commas.",
    overnightDurations: "Enter positive whole nights separated by commas.",
    reminderMinutes: "Enter the lead time as a non-negative whole number.",
  };
  for (const issue of parsed.success ? [] : parsed.error.issues) {
    const field = issue.path[0];
    if (issue.code !== "custom" && typeof field === "string" && Object.hasOwn(messages, field)) {
      Object.assign(fieldErrors, { [field]: [messages[field]] });
    }
  }
  for (const field of ["capacity", "hourlyRateCents", "nightlyRateCents", "reminderMinutes"] as const) {
    if (input[field] > maxDbInteger) {
      fieldErrors[field] = [field.endsWith("Cents") ? "Enter $21,474,836.47 or less." : "Enter 2,147,483,647 or less."];
    }
  }
  for (const field of ["hourlyDurations", "overnightDurations"] as const) {
    if (!input[field].length) {
      fieldErrors[field] ??= ["Keep at least one permitted duration."];
    } else if (field === "overnightDurations" && input[field].some((value) => value > maxDbInteger)) {
      fieldErrors[field] = ["Enter durations of 2,147,483,647 or less."];
    }
  }
  if (input.hourlyEnabled && input.hourlyRateCents > maxEnabledRateCents) {
    fieldErrors.hourlyRateCents = ["Enter $1,000 or less per hour."];
  }
  if (input.overnightEnabled && input.nightlyRateCents > maxEnabledRateCents) {
    fieldErrors.nightlyRateCents = ["Enter $1,000 or less per night."];
  }
  if (input.overnightEnabled && input.overnightDurations.some((value) => value > maxEnabledNights)) {
    fieldErrors.overnightDurations = ["Enter durations of 365 nights or less."];
  }

  if (parsed.success && Object.keys(fieldErrors).length === 0) return { success: true as const, data: { ...parsed.data, payWithinMinutes: input.payWithinMinutes, lotDirections: input.lotDirections } };
  return { success: false as const, fieldErrors };
}
