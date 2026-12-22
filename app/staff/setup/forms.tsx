"use client";

import { useActionState, useState } from "react";
import Image from "next/image";
import { brandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { ArrowLeft } from "lucide-react";
import { SetupActions } from "./setup-actions";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SetupProperty } from "@/lib/server/auth";
import { joinProperty, saveLot, saveLotDraft } from "./actions";

export function PropertyForm({ properties }: { properties: (SetupProperty & { ready?: boolean })[] }) {
  const [error, action, pending] = useActionState(joinProperty, "");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const matching = properties
    .filter(property => `${property.name} ${property.slug}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(Boolean(a.ready)) - Number(Boolean(b.ready)) || a.name.localeCompare(b.name));
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="property-search">Search properties</Label>
        <Input id="property-search" type="search" value={search} onChange={event => setSearch(event.target.value)} />
      </div>
      <div className="grid gap-2" role="group" aria-label="Properties">
        {matching.map(property => (
          <label key={property.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-3 has-checked:border-primary">
            <input type="radio" name="propertyId" value={property.id} checked={selected === property.id} onChange={() => setSelected(property.id)} />
            <Image src={brandLogo(property).src} alt="" width={80} height={40} unoptimized className="h-10 w-20 shrink-0 object-contain" />
            <span>{property.name}</span>
            {property.ready && <span className="ml-auto text-sm text-muted-foreground">Already set up</span>}
          </label>
        ))}
        {!matching.length && <p className="py-3 text-sm text-muted-foreground">No properties found.</p>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <SetupActions>
        <Button type="submit" disabled={pending}>{pending ? "Joining…" : "Continue"}</Button>
      </SetupActions>
    </form>
  );
}

export function LotForm({ draftKey = "lot", draft = {} }: { draftKey?: string; draft?: Record<string, string> }) {
  const [error, action, pending] = useActionState(saveLot, "");
  const [capacity, setCapacity] = useState(draft.capacity ?? "");
  const [lotName, setLotName] = useState(draft.lotName ?? "Public lot");
  const [hourly, setHourly] = useState(draft.hourlyRateCents ?? "3.00");
  const [nightly, setNightly] = useState(draft.nightlyRateCents ?? "20.00");
  return (
    <form action={action} className="grid gap-4" onChange={event => {
      const values = new FormData(event.currentTarget);
      const saved = Object.fromEntries(["lotName", "capacity", "hourlyRateCents", "nightlyRateCents"].map(field => [field, String(values.get(field) ?? "").slice(0, 160)]));
      document.cookie = `setup-lot-${draftKey}=${encodeURIComponent(JSON.stringify(saved))}; Path=/staff/setup; Max-Age=2592000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
    }}>
      <div className="grid gap-2">
        <Label htmlFor="lot-name">Lot name</Label>
        <Input id="lot-name" name="lotName" maxLength={160} required value={lotName} onChange={event => setLotName(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="capacity">Spaces</Label>
        <Input id="capacity" name="capacity" type="number" min={1} step={1} required value={capacity} onChange={event => setCapacity(event.target.value)} />
        <p className="text-xs text-muted-foreground">Number of parking spaces available for permits.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="hourly-rate">Hourly rate ($)</Label>
          <Input id="hourly-rate" name="hourlyRateCents" inputMode="decimal" placeholder="3.00" required value={hourly} onChange={event => setHourly(event.target.value)} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="nightly-rate">Nightly rate ($)</Label>
          <Input id="nightly-rate" name="nightlyRateCents" inputMode="decimal" placeholder="20.00" required value={nightly} onChange={event => setNightly(event.target.value)} />
        </div>
      </div>
      <p className="text-sm text-muted-foreground">You can adjust parking durations, checkout time and email reminders in Settings.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <SetupActions back={<Button type="submit" variant="ghost" className="sm:-ml-3" formAction={saveLotDraft} formNoValidate disabled={pending}><ArrowLeft aria-hidden="true" />Back</Button>}>
        <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Continue"}</Button>
      </SetupActions>
    </form>
  );
}
