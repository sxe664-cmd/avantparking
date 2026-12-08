"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { formatInTimeZone } from "date-fns-tz";
import { startDashboardRefresh } from "./refresh";

export function DashboardRefresh({ serverNow, timezone }: { serverNow: number; timezone: string }) {
  const router = useRouter();
  useEffect(() => startDashboardRefresh(() => router.refresh()), [router]);
  return <p className="text-xs text-muted-foreground">Updated {formatInTimeZone(serverNow, timezone, "h:mm a")}</p>;
}
