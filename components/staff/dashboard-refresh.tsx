"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { formatInTimeZone } from "date-fns-tz";
import { startDashboardRefresh } from "./refresh";

export function DashboardRefresh({ serverNow, timezone }: { serverNow: number; timezone: string }) {
  const router = useRouter();
  const [stale, setStale] = useState(false);
  useEffect(() => startDashboardRefresh(() => router.refresh(), true, (ok) => setStale(!ok)), [router]);
  const updated = formatInTimeZone(serverNow, timezone, "h:mm a");
  return stale
    ? <p role="status" className="text-sm font-medium text-amber-700">Not updating. The parking system can’t be reached. This list is from {updated}.</p>
    : <p className="text-xs text-muted-foreground">Updated {updated}</p>;
}
