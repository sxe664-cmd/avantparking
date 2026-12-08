"use client";

import Link from "next/link";
import { useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { staffStatusLabel } from "./staff-status";

const statuses = ["now", "all", "active", "expired", "pending", "cancelled", "void"] as const;
export function DashboardFilters({ q, status, explicit }: { q: string; status: typeof statuses[number]; explicit: boolean }) {
  const [chosen, setChosen] = useState(explicit && status !== "now");
  return (
    <form action="/staff" method="get" className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b p-3 sm:flex">
      <div className="relative col-span-2 sm:w-full sm:max-w-sm">
        <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
        <Input name="q" aria-label="Search by plate, room, email or code" placeholder="Plate, room, email or code" defaultValue={q} maxLength={254} className="bg-background pl-9" />
      </div>
      <select name={chosen ? "status" : undefined} onChange={(event) => setChosen(event.target.value !== "now")} aria-label="Permit status" defaultValue={status} className="h-9 rounded-md border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring">
        {statuses.map((value) => <option key={value} value={value}>{value === "now" ? "Parked now" : value === "all" ? "All statuses" : staffStatusLabel(value)}</option>)}
      </select>
      <Button type="submit" variant="outline">Apply filters</Button>
      {(q || status !== "now") && <Button asChild variant="ghost"><Link href="/staff">Clear</Link></Button>}
    </form>
  );
}
