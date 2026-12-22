"use client";

import { useActionState, useState } from "react";
import Image from "next/image";
import { brandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SetupProperty } from "@/lib/server/auth";
import { joinProperty, saveLot } from "./actions";

export function PropertyForm({ properties }: { properties: SetupProperty[] }) {
  const [error, action, pending] = useActionState(joinProperty, "");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const matching = properties.filter(property => `${property.name} ${property.slug}`.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="property-search">Search properties</Label>
        <Input id="property-search" type="search" value={search} onChange={event => setSearch(event.target.value)} />
      </div>
      <div className="grid max-h-72 gap-2 overflow-y-auto" role="group" aria-label="Properties">
        {matching.map(property => (
          <label key={property.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-3 has-checked:border-primary">
            <input type="radio" name="propertyId" value={property.id} checked={selected === property.id} onChange={() => setSelected(property.id)} />
            <Image src={brandLogo(property).src} alt="" width={48} height={32} unoptimized className="h-8 w-12 shrink-0 object-contain" />
            <span>{property.name}</span>
          </label>
        ))}
        {!matching.length && <p className="py-3 text-sm text-muted-foreground">No properties found.</p>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={pending}>
        {pending ? "Joining…" : "Join property"}
      </Button>
    </form>
  );
}

export function LotForm() {
  const [error, action, pending] = useActionState(saveLot, "");
  const [capacity, setCapacity] = useState("");
  const [hourly, setHourly] = useState("");
  const [nightly, setNightly] = useState("");
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="capacity">Capacity</Label>
        <Input id="capacity" name="capacity" type="number" min={0} step={1} required value={capacity} onChange={event => setCapacity(event.target.value)} />
        <p className="text-xs text-muted-foreground">Number of parking spaces available for permits.</p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="hourly-rate">Hourly rate ($)</Label>
        <Input id="hourly-rate" name="hourlyRateCents" inputMode="decimal" placeholder="3.00" required value={hourly} onChange={event => setHourly(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="nightly-rate">Nightly rate ($)</Label>
        <Input id="nightly-rate" name="nightlyRateCents" inputMode="decimal" placeholder="20.00" required value={nightly} onChange={event => setNightly(event.target.value)} />
      </div>
      <p className="text-sm text-muted-foreground">You can adjust parking durations, checkout time and email reminders in Settings.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save and continue"}</Button>
    </form>
  );
}
