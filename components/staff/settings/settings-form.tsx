"use client";

import { useState, useTransition, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { saveSettings } from "@/app/staff/(app)/settings/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { ActionResult, SettingsInput } from "@/lib/types";

import type { LotSettings } from "@/lib/server/settings";

type FieldName = keyof SettingsInput | "payWithinMinutes" | "lotDirections";

const sectionClass = "space-y-5 rounded-xl border bg-card p-5 sm:p-6";
const gridClass = "grid gap-5 sm:grid-cols-2";

function displayDollars(cents: number) {
  const digits = String(cents).padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function SettingsForm({
  settings,
  timezones,
  qrSection,
}: {
  settings: LotSettings;
  timezones: string[];
  qrSection: ReactNode;
}) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();
  const errors = result?.ok === false ? result.fieldErrors : undefined;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    setResult(null);
    startTransition(async () => {
      try {
        setResult(await saveSettings(data));
      } catch {
        setResult({ ok: false, error: "The save response was interrupted. Try again." });
      }
    });
  }

  function fieldProps(name: FieldName, hint?: string) {
    const error = errors?.[name]?.[0];
    return {
      id: name,
      name,
      "aria-invalid": !!error,
      "aria-describedby": [hint && `${name}-hint`, error && `${name}-error`].filter(Boolean).join(" ") || undefined,
    };
  }

  function fieldError(name: FieldName) {
    const message = errors?.[name]?.[0];
    return message && <p id={`${name}-error`} className="text-sm text-destructive">{message}</p>;
  }

  function textField(name: FieldName, label: string, props: ComponentProps<typeof Input>, hint?: string) {
    return (
      <div className="min-w-0 space-y-2">
        <Label htmlFor={name}>{label}</Label>
        <Input {...props} {...fieldProps(name, hint)} />
        {hint && <p id={`${name}-hint`} className="text-sm text-muted-foreground">{hint}</p>}
        {fieldError(name)}
      </div>
    );
  }

  function toggle(name: "hourlyEnabled" | "overnightEnabled" | "notifyExpiring" | "notifyExpired", label: string) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={name}>{label}</Label>
          <Switch {...fieldProps(name)} defaultChecked={settings[name]} disabled={pending} />
        </div>
        {fieldError(name)}
      </div>
    );
  }

  return (
    <form method="post" noValidate onSubmit={submit} onChange={() => { if (result?.ok) setResult(null); }}>
      <fieldset disabled={pending} className="min-w-0 space-y-5">
        <section aria-labelledby="property-heading" className={sectionClass}>
          <h2 id="property-heading" className="text-lg font-semibold">Property</h2>
          <div className={gridClass}>
            {textField("propertyName", "Property name", { defaultValue: settings.propertyName, maxLength: 160 })}
            {textField("capacity", "Parking capacity", { defaultValue: settings.capacity, inputMode: "numeric" },
              "Maximum number of concurrent parking permits.")}
            <div className="min-w-0 space-y-2">
              <Label htmlFor="timezone">Time zone</Label>
              <select
                {...fieldProps("timezone")}
                defaultValue={settings.timezone}
                className="h-9 w-full rounded-md border border-input bg-card px-2 text-sm shadow-xs focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive"
              >
                {timezones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
              </select>
              {fieldError("timezone")}
            </div>
            {textField("checkoutTime", "Overnight checkout time", {
              type: "time", defaultValue: settings.checkoutTime.slice(0, 5), min: "06:00", max: "23:59",
            })}
            {textField("payWithinMinutes", "Pay within (minutes)", {
              type: "number", min: 5, max: 240, step: 1, defaultValue: settings.payWithinMinutes,
            }, "Time guests have to pay after parking. They can pay where they have a signal or Wi-Fi.")}
            <div className="min-w-0 space-y-2">
              <Label htmlFor="lotDirections">Directions to the lot</Label>
              <textarea {...fieldProps("lotDirections")} defaultValue={settings.lotDirections} maxLength={500} rows={3}
                className="w-full rounded-md border border-input bg-card p-3 text-sm" />
              <p className="text-sm text-muted-foreground">Optional. Included in parking confirmation emails. Up to 500 characters.</p>
              {fieldError("lotDirections")}
            </div>
          </div>
        </section>

        <section aria-labelledby="rates-heading" className={sectionClass}>
          <h2 id="rates-heading" className="text-lg font-semibold">Rates and policies</h2>
          <div className="space-y-5">
            <div className="space-y-4">
              {toggle("hourlyEnabled", "Enable hourly parking")}
              <div className={gridClass}>
                {textField("hourlyRateCents", "Hourly rate (USD)", {
                  defaultValue: displayDollars(settings.hourlyRateCents), inputMode: "decimal",
                })}
                {textField("hourlyDurations", "Permitted hours", { defaultValue: settings.hourlyDurations.join(", ") },
                  "Enter quick-pick hours separated by commas, e.g. 1, 2, 4. The largest is the longest stay a guest can choose (up to 24 hours).")}
              </div>
            </div>
            <div className="space-y-4 border-t pt-5">
              {toggle("overnightEnabled", "Enable overnight parking")}
              <div className={gridClass}>
                {textField("nightlyRateCents", "Nightly rate (USD)", {
                  defaultValue: displayDollars(settings.nightlyRateCents), inputMode: "decimal",
                })}
                {textField("overnightDurations", "Permitted nights", { defaultValue: settings.overnightDurations.join(", ") },
                  "Separate whole nights with commas, e.g. 1, 2, 3.")}
              </div>
            </div>
          </div>
        </section>

        {qrSection}

        <section aria-labelledby="notifications-heading" className={sectionClass}>
          <div className="space-y-1">
            <h2 id="notifications-heading" className="text-lg font-semibold">Notifications</h2>
            <p className="text-sm text-muted-foreground">Guests receive confirmations when email sending is set up below.</p>
          </div>
          <div className={gridClass}>
            {textField("reminderMinutes", "Reminder lead time (minutes)", {
              defaultValue: settings.reminderMinutes, inputMode: "numeric",
            }, "How long before a permit expires to send a reminder.")}
            <div className="space-y-4 sm:pt-1">
              {toggle("notifyExpiring", "Send expiration reminders")}
              {toggle("notifyExpired", "Send expired permit notices")}
            </div>
          </div>
        </section>
      </fieldset>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save settings"}</Button>
        <p role="status" className="text-sm text-success">
          {result?.ok && "Settings saved."}
        </p>
        {result?.ok === false && <p role="alert" className="text-sm text-destructive">{result.error}</p>}
      </div>
    </form>
  );
}
