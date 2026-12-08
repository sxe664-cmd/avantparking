export function countdownStage(endsAt: number, now: number, reminderMinutes: number) {
  const remaining = endsAt - now;
  return remaining <= 0 ? "expired" : remaining <= reminderMinutes * 60_000 ? "expiring" : "active";
}

export function formatCountdown(remaining: number) {
  const seconds = Math.max(0, Math.ceil(remaining / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (!seconds) return "Time is up";
  if (days) return `${days}d ${hours}h ${minutes}m left`;
  return `${hours ? `${hours}h ` : ""}${minutes}m ${String(seconds % 60).padStart(2, "0")}s left`;
}
