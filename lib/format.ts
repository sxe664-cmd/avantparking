import type { ParkingMode } from "./types";

export function formatMoney(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

export function formatDateTime(date: Date | string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(date));
}

export function formatDuration(quantity: number, mode: ParkingMode = "hourly"): string {
  const unit = mode === "hourly" ? "hour" : "night";
  return `${quantity} ${unit}${quantity === 1 ? "" : "s"}`;
}
