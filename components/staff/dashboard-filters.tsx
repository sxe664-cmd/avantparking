"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { dashboardHref, type DashboardView } from "@/app/staff/dashboard-data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { staffStatusLabel } from "./staff-status";

const statuses = ["now", "all", "active", "expired", "pending", "cancelled", "void"] as const;
const SEARCH_DELAY_MS = 300;

// Filters apply as staff type or pick, without a submit button. The inputs own what staff
// see; the URL follows them, and only a URL change made elsewhere (Back) overwrites them.
export function DashboardFilters({ view }: { view: DashboardView }) {
  const router = useRouter();
  const [q, setQ] = useState(view.q);
  const [explicitStatus, setExplicitStatus] = useState(view.explicitStatus);
  const status = explicitStatus ?? (q.trim() ? "all" : "now");
  const urlHref = dashboardHref(view, false);
  const sent = useRef(urlHref);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (urlHref === sent.current) return;
    sent.current = urlHref;
    setQ(view.q);
    setExplicitStatus(view.explicitStatus);
  }, [urlHref, view.q, view.explicitStatus]);
  useEffect(() => () => clearTimeout(timer.current), []);

  function apply(nextQ: string, nextStatus: DashboardView["explicitStatus"]) {
    clearTimeout(timer.current);
    const href = dashboardHref({ ...view, q: nextQ.trim().slice(0, 254), explicitStatus: nextStatus }, false);
    if (href === sent.current) return;
    sent.current = href;
    router.replace(href, { scroll: false });
  }

  return (
    <form onSubmit={(event) => { event.preventDefault(); apply(q, explicitStatus); }} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b p-3 sm:flex">
      <div className="relative col-span-2 sm:w-full sm:max-w-sm">
        <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
        <Input type="search" aria-label="Search by plate, email or code" placeholder="Plate, email or code" value={q} maxLength={254} className="bg-background pl-9"
          onChange={(event) => {
            const value = event.target.value;
            setQ(value);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => apply(value, explicitStatus), SEARCH_DELAY_MS);
          }} />
      </div>
      <select aria-label="Permit status" value={status} className="h-9 rounded-md border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
        onChange={(event) => {
          const value = event.target.value as typeof statuses[number];
          const next = value === "now" ? undefined : value;
          setExplicitStatus(next);
          apply(q, next);
        }}>
        {statuses.map((value) => <option key={value} value={value}>{value === "now" ? "Parked now" : value === "all" ? "All statuses" : staffStatusLabel(value)}</option>)}
      </select>
      {(q || status !== "now") && <Button type="button" variant="ghost" onClick={() => { setQ(""); setExplicitStatus(undefined); apply("", undefined); }}>Clear</Button>}
    </form>
  );
}
