"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { countdownStage, formatCountdown } from "./countdown";

// Device time at which each server render was first seen. Going Back reuses the old render,
// so restarting from "now" would hand the guest the time they spent away.
const firstSeen = new Map<number, number>();

export function PermitCountdown({ endsAt, serverNow, reminderMinutes }: { endsAt: string; serverNow: number; reminderMinutes: number }) {
  const router = useRouter();
  const [clock, setClock] = useState({ serverNow, now: serverNow });
  const now = clock.serverNow === serverNow ? clock.now : serverNow;
  useEffect(() => {
    const deviceStart = firstSeen.get(serverNow) ?? Date.now();
    firstSeen.set(serverNow, deviceStart);
    const end = Date.parse(endsAt);
    let stage = countdownStage(end, serverNow, reminderMinutes);
    const update = () => {
      // Elapsed wall time includes phone sleep; the server anchor removes device clock skew.
      const current = serverNow + Date.now() - deviceStart;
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
