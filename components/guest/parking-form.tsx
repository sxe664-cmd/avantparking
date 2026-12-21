"use client";

import { useActionState, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { HOURLY_MIN_MINUTES, quote } from "@/lib/pricing";
import { formatDateTime, formatDuration, formatMoney } from "@/lib/format";
import type { ParkingMode, Quote, Settings } from "@/lib/types";
import { startServerClock } from "@/lib/countdown";
import { DurationDial } from "./duration-dial";
import { useParams } from "next/navigation";
import { TERMS_VERSION, type CheckoutResult } from "./quote-confirmation";
import { extendAction } from "@/app/(guest)/actions";

const selectedButton = "aria-pressed:bg-[#02254a] aria-pressed:hover:bg-[#02254a]/90";

type Register = (previous: CheckoutResult, form: FormData) => Promise<CheckoutResult>;
// A booking form gets `register` already bound to its property by the page; an extension form gets the permit token.
export function ParkingForm({ settings, initialNow, register, extension, prefill }: { settings: Settings; initialNow: string; prefill?: { plate: string; email: string } } & ({ register: Register; extension?: undefined } | { register?: undefined; extension: { token: string; endsAt: string } })) {
  const parkingTypeLabel = useId();
  const { property } = useParams<{ property?: string }>();
  const [accepted, setAccepted] = useState(false);
  const modes = (["hourly", "overnight"] as const).filter((value) =>
    value === "hourly" ? settings.hourlyEnabled : settings.overnightEnabled,
  );
  const [mode, setMode] = useState<ParkingMode>(settings.hourlyEnabled ? "hourly" : "overnight");
  const durationPanel = useRef<HTMLDivElement>(null);
  const previousPanelHeight = useRef<number | null>(null);
  const overnightDefault = settings.overnightDurations[0] ?? 0;
  const [quantity, setQuantity] = useState(settings.hourlyEnabled ? HOURLY_MIN_MINUTES : overnightDefault);
  const isExtension = Boolean(extension);
  const serverNow = Date.parse(initialNow);
  const [clock, setClock] = useState({ serverNow, now: serverNow });
  const now = clock.serverNow === serverNow ? clock.now : serverNow;
  const [fields, setFields] = useState({ plate: prefill?.plate ?? "", make: "", email: prefill?.email ?? "" });
  const [state, action, pending] = useActionState<CheckoutResult, FormData>(extension ? extendAction.bind(null, extension.token) : register, { ok: true });
  useEffect(() => {
    const readNow = isExtension ? startServerClock(serverNow) : Date.now;
    const update = () => setClock({ serverNow, now: readNow() });
    const timer = setInterval(update, isExtension ? 1000 : 60_000);
    if (isExtension) document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      if (isExtension) document.removeEventListener("visibilitychange", update);
    };
  }, [isExtension, serverNow]);
  const formRef = useRef<HTMLFormElement>(null);
  // On a slow connection a guest can type before React loads. Adopt that text, or the next render erases it.
  useLayoutEffect(() => {
    const typed = [...(formRef.current?.querySelectorAll("input[id]") ?? [])]
      .flatMap((input) => input instanceof HTMLInputElement && input.value ? [[input.name, input.value]] : []);
    if (typed.length) setFields((current) => ({ ...current, ...Object.fromEntries(typed) }));
  }, []);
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
  try { preview = quote(settings, mode, quantity, extension?.endsAt ?? new Date(now)); } catch { /* Invalid settings must never look like a free permit. */ }
  const confirming = state.updatedQuote && state.mode === mode && state.quantity === quantity;
  if (confirming) preview = state.updatedQuote ?? preview;
  const errors = !state.ok ? state.fieldErrors : undefined;
  const expired = extension && Date.parse(extension.endsAt) <= now;

  const editingExtension = isExtension && (pending || !state.ok || mode !== modes[0]
    || quantity !== (mode === "hourly" ? HOURLY_MIN_MINUTES : overnightDefault));
  return <form ref={formRef} action={action} data-permit-editing={editingExtension || undefined} className="space-y-6">
    <input type="hidden" name="endsAt" value={preview?.endsAt ?? ""} />
    <input type="hidden" name="amountCents" value={preview?.amountCents ?? ""} />
    <fieldset disabled={pending} className="space-y-6 disabled:opacity-70">
      {!extension && <div>
        <p className="mb-3 text-right text-xs text-muted-foreground">* Required fields</p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-5">
          {([
            { name: "plate", label: "License plate", type: "text", autoComplete: "off", placeholder: "ABC1234", required: true, maxLength: 20 },
            { name: "make", label: "Vehicle make", type: "text", autoComplete: "off", placeholder: "Toyota", required: true, maxLength: 80 },
            { name: "email", label: "Email address", type: "email", autoComplete: "email", required: true, maxLength: 254 },
          ] as const).map(({ name, label, ...input }) => (
            <div key={name} className={name === "email" ? "col-span-2" : ""}>
              <label htmlFor={name} className="mb-2 block text-sm font-medium">
                {label}{input.required && <span aria-hidden="true" className="ml-1 text-muted-foreground">*</span>}
              </label>
              <Input {...input} id={name} name={name}
                autoCapitalize={name === "plate" ? "characters" : name === "email" ? "none" : undefined}
                autoCorrect="off" spellCheck={false}
                className={`h-12 border-slate-500/80 bg-slate-50 shadow-none placeholder:text-slate-500 focus-visible:border-sky-800 focus-visible:ring-sky-800/25 ${name === "plate" ? "uppercase" : ""}`}
                value={fields[name]} onChange={(event) => setFields({ ...fields, [name]: event.target.value })}
                aria-invalid={Boolean(errors?.[name])} aria-describedby={errors?.[name] ? `${name}-error` : undefined} />
              {errors?.[name] && <p id={`${name}-error`} className="mt-1 text-sm text-destructive">{errors[name]?.join(". ")}</p>}
            </div>
          ))}
        </div>
      </div>}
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
    {!extension && <section aria-label="Review parking terms" className="space-y-4">
      <ul className="space-y-2 text-sm leading-6">
        <li>You pay {preview ? formatMoney(preview.unitRateCents) : "the displayed rate"} per {mode === "hourly" ? "hour" : "night"}.</li>
        <li>Refunds follow the <a className="underline" href={`/${property}/refunds`} target="_blank" rel="noopener noreferrer">refund policy</a>.</li>
        <li>Staying past your permit&apos;s end time may lead to action under the parking terms.</li>
      </ul>
      <input type="hidden" name="termsVersion" value={TERMS_VERSION} />
      <label className="flex min-h-12 cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" name="accepted" value="true" required checked={accepted} onChange={event => setAccepted(event.target.checked)} className="size-5 shrink-0" />
        <span>I agree to the <a className="underline underline-offset-2" href={`/${property}/terms`} target="_blank" rel="noopener noreferrer">terms</a></span>
      </label>
    </section>}
    {!state.ok && <p role="alert" className="rounded-lg border border-destructive/20 bg-red-50 p-4 text-sm leading-6 text-destructive">{state.error}</p>}
    {expired && <p role="alert" className="text-sm text-destructive">Your permit has expired. Please register again for parking.</p>}
    <Button type="submit" className="h-13 w-full bg-[#02254a] text-base hover:bg-[#02254a]/90" disabled={pending || !preview || Boolean(expired) || (!extension && !accepted)}>{pending ? "Opening secure payment…" : `${confirming ? "Confirm updated quote" : extension ? "Pay for extension" : "Continue to payment"} · ${preview ? formatMoney(preview.amountCents) : "—"}`}</Button>
  </form>;
}
