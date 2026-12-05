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
  if (mode === "overnight") return quantity === 1 ? "1 night" : `${quantity} nights`;
  const hours = Math.floor(quantity / 60);
  const minutes = quantity % 60;
  if (!hours) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const label = hours === 1 ? "1 hour" : `${hours} hours`;
  if (!minutes) return label;
  return `${label} ${minutes === 1 ? "1 minute" : `${minutes} minutes`}`;
}
