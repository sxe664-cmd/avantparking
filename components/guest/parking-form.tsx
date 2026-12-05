"use client";

import { useActionState, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { HOURLY_MIN_MINUTES, quote } from "@/lib/pricing";
import { formatDateTime, formatDuration, formatMoney } from "@/lib/format";
import type { ParkingMode, Quote, Settings } from "@/lib/types";
import { PLATE_MAX, PLATE_MIN } from "@/lib/validation";
import { DurationDial } from "./duration-dial";
import type { CheckoutResult } from "./quote-confirmation";
import { extendAction, registerAction } from "@/app/(guest)/actions";

export function ParkingForm({ settings, initialNow, extension }: { settings: Settings; initialNow: string; extension?: { token: string; endsAt: string } }) {
  const [mode, setMode] = useState<ParkingMode>(settings.hourlyEnabled ? "hourly" : "overnight");
  const overnightDefault = settings.overnightDurations[0] ?? 0;
  const [quantity, setQuantity] = useState(settings.hourlyEnabled ? HOURLY_MIN_MINUTES : overnightDefault);
  const [now, setNow] = useState(initialNow);
  const [fields, setFields] = useState({ room: "", plate: "", make: "", color: "", email: "" });
  const [state, action, pending] = useActionState<CheckoutResult, FormData>(extension ? extendAction.bind(null, extension.token) : registerAction, { ok: true });
  useEffect(() => { const timer = setInterval(() => setNow(new Date().toISOString()), 60_000); return () => clearInterval(timer); }, []);
  let preview: Quote | null = null;
  try { preview = quote(settings, mode, quantity, extension?.endsAt ?? now); } catch { /* Invalid settings must never look like a free permit. */ }
  const confirming = state.updatedQuote && state.mode === mode && state.quantity === quantity;
  if (confirming) preview = state.updatedQuote ?? preview;
  const errors = !state.ok ? state.fieldErrors : undefined;
  const expired = extension && Date.parse(extension.endsAt) <= Date.parse(now);

  return <form action={action} className="space-y-6">
    <input type="hidden" name="endsAt" value={preview?.endsAt ?? ""} />
    <input type="hidden" name="amountCents" value={preview?.amountCents ?? ""} />
    <fieldset disabled={pending} className="space-y-6 disabled:opacity-70">
      {!extension && <div className="grid grid-cols-2 gap-x-4 gap-y-5">{([
        ["room", "Room number", "text", "off"], ["plate", "License plate", "text", "off"],
        ["make", "Make (optional)", "text", "off"], ["color", "Color (optional)", "text", "off"],
        ["email", "Email address", "email", "email"],
      ] as const).map(([name, label, type, autoComplete]) => <div key={name} className={name === "email" ? "col-span-2" : ""}>
        <label htmlFor={name} className="mb-2 block text-sm font-medium">{label}</label>
        <Input id={name} name={name} type={type} autoComplete={autoComplete} autoCapitalize={name === "plate" ? "characters" : name === "email" ? "none" : undefined} autoCorrect="off" spellCheck={false} required={name === "room" || name === "plate" || name === "email"} maxLength={name === "plate" ? 20 : name === "room" ? 30 : name === "email" ? 254 : 80} className={`h-12 border-slate-500/80 bg-slate-50 shadow-none focus-visible:border-sky-800 focus-visible:ring-sky-800/25 ${name === "plate" ? "uppercase" : ""}`} value={fields[name]} onChange={(event) => setFields({ ...fields, [name]: event.target.value })} aria-invalid={Boolean(errors?.[name])} aria-describedby={[name === "plate" && "plate-hint", errors?.[name] && `${name}-error`].filter(Boolean).join(" ") || undefined} />
        {name === "plate" && <p id="plate-hint" className="mt-1 text-sm text-muted-foreground">{PLATE_MIN} to {PLATE_MAX} letters and numbers</p>}
        {errors?.[name] && <p id={`${name}-error`} className="mt-1 text-sm text-destructive">{errors[name]?.join(". ")}</p>}
      </div>)}</div>}
      <fieldset><legend className="mb-3 text-sm font-medium">Parking type</legend><div className="flex gap-2 rounded-lg bg-muted p-1">{(["hourly", "overnight"] as const).filter((value) => value === "hourly" ? settings.hourlyEnabled : settings.overnightEnabled).map((value) => <Button key={value} type="button" variant={value === mode ? "default" : "ghost"} className="h-11 flex-1" aria-pressed={value === mode} onClick={() => {
        if (value === mode) return;
        setMode(value);
        setQuantity(value === "hourly" ? HOURLY_MIN_MINUTES : overnightDefault);
      }}>{value === "hourly" ? "Hourly" : "Overnight"}</Button>)}</div><input type="hidden" name="mode" value={mode} />{errors?.mode && <p className="mt-2 text-sm text-destructive">{errors.mode.join(". ")}</p>}</fieldset>
      <fieldset>
        <legend className="mb-3 text-sm font-medium">{extension ? "Add more time" : "How long are you parking?"}</legend>
        {mode === "hourly" ? <DurationDial quantity={quantity} maxMinutes={Math.max(...settings.hourlyDurations) * 60} disabled={pending} onChange={setQuantity} /> :
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {settings.overnightDurations.map((value) => <Button key={value} type="button" variant={value === quantity ? "default" : "outline"}
              className="h-12" aria-pressed={value === quantity} onClick={() => setQuantity(value)}>{formatDuration(value, mode)}</Button>)}
          </div>}
        <input type="hidden" name="quantity" value={quantity} />
        {errors?.quantity && <p className="mt-2 text-sm text-destructive">{errors.quantity.join(". ")}</p>}
      </fieldset>
    </fieldset>
    <div aria-live="polite" className="border-y py-5">{preview ? <><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">{extension ? "Extension total" : "Total"}</span><strong className="text-2xl tracking-tight">{formatMoney(preview.amountCents)}</strong></div><p className="mt-3 text-sm leading-6"><span className="text-muted-foreground">{extension ? "New valid until" : "Valid until"}</span><br /><strong className="font-medium">{formatDateTime(preview.endsAt, settings.timezone)}</strong></p></> : <p className="text-sm text-destructive">Parking rates are unavailable. Please contact the front desk.</p>}</div>
    {!state.ok && <p role="alert" className="rounded-lg border border-destructive/20 bg-red-50 p-4 text-sm leading-6 text-destructive">{state.error}</p>}
    {expired && <p role="alert" className="text-sm text-destructive">Your permit has expired. Please register again for parking.</p>}
    <Button type="submit" className="h-13 w-full text-base" disabled={pending || !preview || Boolean(expired)}>{pending ? "Opening secure payment…" : `${confirming ? "Confirm updated quote" : extension ? "Pay for extension" : "Continue to payment"} · ${preview ? formatMoney(preview.amountCents) : "—"}`}</Button>
    <p className="text-center text-xs leading-5 text-muted-foreground">Secure payment on Stripe. This is test mode; no real payment is collected.<br />Your parking is confirmed after payment.</p>
  </form>;
}
