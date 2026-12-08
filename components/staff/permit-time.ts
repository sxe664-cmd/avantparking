import type { PermitStatus } from "@/lib/types";

export function permitTimeLeft(status: PermitStatus, endsAt: number, now: number) {
  if (status !== "active") return "";
  const remaining = endsAt - now;
  const minutes = remaining > 0 ? Math.ceil(remaining / 60_000) : Math.floor(-remaining / 60_000);
  const duration = `${minutes >= 60 ? `${Math.floor(minutes / 60)}h ` : ""}${minutes % 60}m`;
  if (remaining > 0) return `${duration} left`;
  return minutes ? `Ended ${duration} ago` : "Just ended";
}
