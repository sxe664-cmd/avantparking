"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { countdownStage, formatCountdown, startServerClock } from "@/lib/countdown";

export function PermitCountdown({ endsAt, serverNow, reminderMinutes }: { endsAt: string; serverNow: number; reminderMinutes: number }) {
  const router = useRouter();
  const [clock, setClock] = useState({ serverNow, now: serverNow });
  const now = clock.serverNow === serverNow ? clock.now : serverNow;
  useEffect(() => {
    const readNow = startServerClock(serverNow);
    const end = Date.parse(endsAt);
    let stage = countdownStage(end, serverNow, reminderMinutes);
    const update = () => {
      const current = readNow();
      setClock({ serverNow, now: current });
      const next = countdownStage(end, current, reminderMinutes);
      // Refreshing with no signal would replace the permit with the browser's error page.
      if (next !== stage && navigator.onLine) { stage = next; router.refresh(); }
    };
    const timer = setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [endsAt, serverNow, reminderMinutes, router]);
  return <p aria-live="off" aria-label="Parking time remaining" className="mt-6 text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">{formatCountdown(Date.parse(endsAt) - now)}</p>;
}
