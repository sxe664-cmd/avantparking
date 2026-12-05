"use client";

import { useActionState, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { HOURLY_MIN_MINUTES, quote } from "@/lib/pricing";
import { formatDateTime, formatDuration, formatMoney } from "@/lib/format";
import type { ParkingMode, Quote, Settings } from "@/lib/types";
import { DurationDial } from "./duration-dial";
import type { CheckoutResult } from "./quote-confirmation";
import { extendAction, registerAction } from "@/app/(guest)/actions";

const selectedButton = "aria-pressed:bg-[#02254a] aria-pressed:hover:bg-[#02254a]/90";

export function ParkingForm({ settings, initialNow, extension }: { settings: Settings; initialNow: string; extension?: { token: string; endsAt: string } }) {
  const parkingTypeLabel = useId();
  const modes = (["hourly", "overnight"] as const).filter((value) =>
    value === "hourly" ? settings.hourlyEnabled : settings.overnightEnabled,
  );
  const [mode, setMode] = useState<ParkingMode>(settings.hourlyEnabled ? "hourly" : "overnight");
  const durationPanel = useRef<HTMLDivElement>(null);
  const previousPanelHeight = useRef<number | null>(null);
  const overnightDefault = settings.overnightDurations[0] ?? 0;
  const [quantity, setQuantity] = useState(settings.hourlyEnabled ? HOURLY_MIN_MINUTES : overnightDefault);
  const [now, setNow] = useState(initialNow);
  const [fields, setFields] = useState({ room: "", plate: "", make: "", color: "", email: "", phone: "" });
  const [state, action, pending] = useActionState<CheckoutResult, FormData>(extension ? extendAction.bind(null, extension.token) : registerAction, { ok: true });
  useEffect(() => { const timer = setInterval(() => setNow(new Date().toISOString()), 60_000); return () => clearInterval(timer); }, []);
  useLayoutEffect(() => {
    const panel = durationPanel.current;
    const content = panel?.firstElementChild;
    const fromHeight = previousPanelHeight.current;
    previousPanelHeight.current = null;
    if (!panel || !content || fromHeight === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    panel.style.overflow = "hidden";
    const resize = panel.animate(
      [{ height: `${fromHeight}px` }, { height: `${panel.getBoundingClientRect().height}px` }],
      { duration: 400, easing: "cubic-bezier(0.42, 0, 0.2, 1)" },
    );
    const reveal = content.animate(
      [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "translateY(0)" }],
      { duration: 260, easing: "ease-out" },
    );
    resize.onfinish = () => { panel.style.overflow = ""; };
    return () => {
      resize.cancel();
      reveal.cancel();
      panel.style.overflow = "";
    };
  }, [mode]);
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
        ["email", "Email address", "email", "email"], ["phone", "Phone number", "tel", "tel"],
      ] as const).map(([name, label, type, autoComplete]) => <div key={name} className={name === "email" || name === "phone" ? "col-span-2" : ""}>
        <label htmlFor={name} className="mb-2 block text-sm font-medium">{label}</label>
        <Input id={name} name={name} type={type} autoComplete={autoComplete} autoCapitalize={name === "plate" ? "characters" : name === "email" ? "none" : undefined} autoCorrect="off" spellCheck={false} required={name !== "make" && name !== "color"} maxLength={name === "plate" ? 20 : name === "room" ? 30 : name === "email" ? 254 : name === "phone" ? 40 : 80} className={`h-12 border-slate-500/80 bg-slate-50 shadow-none focus-visible:border-sky-800 focus-visible:ring-sky-800/25 ${name === "plate" ? "uppercase" : ""}`} value={fields[name]} onChange={(event) => setFields({ ...fields, [name]: event.target.value })} aria-invalid={Boolean(errors?.[name])} aria-describedby={errors?.[name] ? `${name}-error` : undefined} />
        {errors?.[name] && <p id={`${name}-error`} className="mt-1 text-sm text-destructive">{errors[name]?.join(". ")}</p>}
      </div>)}</div>}
      <fieldset>
        <legend id={parkingTypeLabel} className="mb-3 text-sm font-medium">Parking type</legend>
        <div
          role="radiogroup"
          aria-labelledby={parkingTypeLabel}
          className={`relative isolate grid rounded-full bg-neutral-200/75 p-1 ${modes.length === 2 ? "grid-cols-2" : "grid-cols-1"}`}
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-1 z-0">
            <div className={`relative h-full transition-transform duration-[400ms] ease-[cubic-bezier(0.42,0,0.2,1)] motion-reduce:transition-none ${modes.length === 2 ? "w-1/2" : "w-full"} ${modes.length === 2 && mode === "overnight" ? "transform-[translateX(100%)]" : "transform-[translateX(0%)]"}`}>
              <div className="absolute inset-x-1 inset-y-0.5 rounded-full border border-transparent shadow-sm [background:linear-gradient(#02254a,#02254a)_padding-box,linear-gradient(to_bottom,#8dc4ee,#01152b)_border-box]" />
            </div>
          </div>
          {modes.map((value) => (
            <label key={value} className="relative z-10">
              <input type="radio" name="mode" value={value} checked={mode === value}
                className="peer absolute inset-0 m-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
                onChange={() => {
                  previousPanelHeight.current = durationPanel.current?.getBoundingClientRect().height ?? null;
                  setMode(value);
                  setQuantity(value === "hourly" ? HOURLY_MIN_MINUTES : overnightDefault);
                }} />
              <span className="flex h-11 items-center justify-center rounded-full px-4 text-sm font-medium text-muted-foreground transition-colors delay-[100ms] duration-[160ms] ease-in-out peer-checked:text-white peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 motion-reduce:transition-none">
                {value === "hourly" ? "Hourly" : "Overnight"}
              </span>
            </label>
          ))}
        </div>
        {errors?.mode && <p className="mt-2 text-sm text-destructive">{errors.mode.join(". ")}</p>}
      </fieldset>
      <fieldset>
        <legend className="mb-3 text-sm font-medium">{extension ? "Add more time" : "How long are you parking?"}</legend>
        <div ref={durationPanel}>
          <div>
            {mode === "hourly" ? <DurationDial quantity={quantity} maxMinutes={Math.max(...settings.hourlyDurations) * 60} disabled={pending} onChange={setQuantity} /> :
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {settings.overnightDurations.map((value) => <Button key={value} type="button" variant={value === quantity ? "default" : "outline"}
                  className={`h-12 ${selectedButton}`} aria-pressed={value === quantity} onClick={() => setQuantity(value)}>{formatDuration(value, mode)}</Button>)}
              </div>}
          </div>
        </div>
        <input type="hidden" name="quantity" value={quantity} />
        {errors?.quantity && <p className="mt-2 text-sm text-destructive">{errors.quantity.join(". ")}</p>}
      </fieldset>
    </fieldset>
    <div aria-live="polite" className="border-y py-5">{preview ? <><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">{extension ? "Extension total" : "Total"}</span><strong className="text-2xl tracking-tight">{formatMoney(preview.amountCents)}</strong></div><p className="mt-3 text-sm leading-6"><span className="text-muted-foreground">{extension ? "New valid until" : "Valid until"}</span><br /><strong className="font-medium">{formatDateTime(preview.endsAt, settings.timezone)}</strong></p></> : <p className="text-sm text-destructive">Parking rates are unavailable. Please contact the front desk.</p>}</div>
    {!state.ok && <p role="alert" className="rounded-lg border border-destructive/20 bg-red-50 p-4 text-sm leading-6 text-destructive">{state.error}</p>}
    {expired && <p role="alert" className="text-sm text-destructive">Your permit has expired. Please register again for parking.</p>}
    <Button type="submit" className="h-13 w-full bg-[#02254a] text-base hover:bg-[#02254a]/90" disabled={pending || !preview || Boolean(expired)}>{pending ? "Opening secure payment…" : `${confirming ? "Confirm updated quote" : extension ? "Pay for extension" : "Continue to payment"} · ${preview ? formatMoney(preview.amountCents) : "—"}`}</Button>
  </form>;
}
