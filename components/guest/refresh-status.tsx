"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

export function RefreshStatus({ automatic = false }: { automatic?: boolean }) {
  const router = useRouter();
  const [count, setCount] = useState(0);
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    if (!automatic || count >= 12) return;
    const timer = setTimeout(() => { setCount((value) => value + 1); router.refresh(); }, 5_000);
    return () => clearTimeout(timer);
  }, [automatic, count, router]);
  return <div className="mt-4 space-y-2"><p aria-live="polite" className="text-xs text-muted-foreground">{automatic && count < 12 ? "Checking payment every few seconds…" : "If you’ve paid, refresh to check your latest status. If it still hasn’t updated, contact the front desk."}</p><Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => startTransition(() => router.refresh())}>{pending ? "Refreshing…" : "Refresh status"}</Button></div>;
}
