"use client";

import { useEffect, useState } from "react";
import { formatCountdown, startServerClock } from "@/lib/countdown";

export function PermitCountdown({ endsAt, serverNow }: { endsAt: string; serverNow: number }) {
  const [clock, setClock] = useState({ serverNow, now: serverNow });
  const now = clock.serverNow === serverNow ? clock.now : serverNow;
  useEffect(() => {
    const readNow = startServerClock(serverNow);
    const update = () => setClock({ serverNow, now: readNow() });
    const timer = setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [serverNow]);
  return <p aria-live="off" aria-label="Parking time remaining" className="mt-6 text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">{formatCountdown(Date.parse(endsAt) - now)}</p>;
}
