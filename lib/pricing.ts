import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import type { ParkingMode, Quote, Settings } from "./types";

export function quote(
  settings: Settings,
  mode: ParkingMode,
  quantity: number,
  start: Date | string,
): Quote {
  const enabled = mode === "hourly" ? settings.hourlyEnabled : settings.overnightEnabled;
  const durations = mode === "hourly" ? settings.hourlyDurations : settings.overnightDurations;
  if (!enabled) throw new RangeError("This parking mode is disabled");
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || !durations.includes(quantity)) {
    throw new RangeError("This duration is not permitted");
  }
  const startsAt = new Date(Math.floor(new Date(start).getTime() / 60_000) * 60_000);
  if (!Number.isFinite(startsAt.getTime())) throw new RangeError("Invalid start time");
  let endsAt: Date;
  if (mode === "hourly") {
    endsAt = new Date(startsAt.getTime() + quantity * 3_600_000);
  } else {
    const localDate = formatInTimeZone(startsAt, settings.timezone, "yyyy-MM-dd");
    const localHour = Number(formatInTimeZone(startsAt, settings.timezone, "H"));
    // UTC arithmetic advances calendar dates without inheriting the machine's timezone.
    const day = new Date(`${localDate}T00:00:00.000Z`);
    day.setUTCDate(day.getUTCDate() + quantity - (localHour < 6 ? 1 : 0));
    for (;;) {
      endsAt = fromZonedTime(`${day.toISOString().slice(0, 10)}T${settings.checkoutTime}`, settings.timezone);
      if (endsAt.getTime() - startsAt.getTime() >= 3_600_000 || !Number.isFinite(endsAt.getTime())) break;
      day.setUTCDate(day.getUTCDate() + 1);
    }
  }
  const unitRateCents = mode === "hourly" ? settings.hourlyRateCents : settings.nightlyRateCents;
  const amountCents = quantity * unitRateCents;
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw new RangeError("Invalid price");
  return { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), unitRateCents, amountCents };
}
