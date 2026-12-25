"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { createPermit, sendPayLink } from "@/app/staff/actions";
import { HourlyDuration } from "@/components/hourly-duration";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { startServerClock } from "@/lib/countdown";
import { formatDateTime, formatDuration, formatMoney } from "@/lib/format";
import { HOURLY_MIN_MINUTES, quote } from "@/lib/pricing";
import type { ParkingMode, Quote, Settings } from "@/lib/types";
import { staffCreateSchema } from "@/lib/validation";
import { AmountField, selectClass, usdToCents, VehicleFields } from "./permit-fields";

export function NewPermit({ settings, serverNow }: { settings: Settings; serverNow: number }) {
  const defaultMode = settings.hourlyEnabled ? "hourly" : "overnight";
  const overnightDefault = settings.overnightDurations[0] ?? 0;
  const defaultQuantity = defaultMode === "hourly" ? HOURLY_MIN_MINUTES : overnightDefault;
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<"manual" | "complimentary" | "pay_link">("manual");
  const [mode, setMode] = useState<ParkingMode>(defaultMode);
  const [quantity, setQuantity] = useState(defaultQuantity);
  const [now, setNow] = useState<Date | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  let preview: Quote | null = null;
  try {
    if (now) preview = quote(settings, mode, quantity, now);
  } catch { /* An unavailable quote must keep permit creation disabled. */ }

  useEffect(() => {
    const readNow = startServerClock(serverNow);
    if (!open) return;
    const timer = window.setInterval(() => setNow(new Date(readNow())), 1_000);
    return () => window.clearInterval(timer);
  }, [open, serverNow]);

  function changeOpen(next: boolean) {
    if (pending) return;
    if (next) {
      setSource("manual");
      setMode(defaultMode);
      setQuantity(defaultQuantity);
      setNow(new Date(startServerClock(serverNow)()));
      setError("");
    }
    setOpen(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (source === "pay_link") {
      setPending(true);
      setError("");
      try {
        const result = await sendPayLink(Object.fromEntries(fields));
        if (!result.ok) { setError(result.error); return; }
        toast.success("Pay link sent.");
        setOpen(false);
      } catch { setError("Could not confirm the email was sent. Check with the guest before trying again."); }
      finally { setPending(false); }
      return;
    }
    const parsed = staffCreateSchema.safeParse({
      ...Object.fromEntries(fields), source, mode, quantity,
      amountCents: source === "manual" ? usdToCents(fields.get("amount")) : 0,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the permit details.");
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = await createPermit(parsed.data);
      if (!result.ok) {
        setError(result.error);
        toast.error(result.error);
        return;
      }
      toast.success("Permit created.", {
        description: result.data ? `Valid until ${formatDateTime(result.data.endsAt, settings.timezone)}` : undefined,
      });
      setOpen(false);
    } catch {
      setError("Could not confirm the permit was created. Refresh before retrying.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button><Plus aria-hidden="true" />New permit</Button></DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New permit</DialogTitle>
          <DialogDescription>Issue a permit at the front desk.</DialogDescription>
        </DialogHeader>
        <form method="post" onSubmit={submit}>
          <fieldset disabled={pending} className="grid min-w-0 gap-3">
            <Label htmlFor={`${formId}-source`} className="grid gap-1.5">Permit type
              <select id={`${formId}-source`} className={selectClass} value={source} onChange={(event) => setSource(event.target.value === "pay_link" ? "pay_link" : event.target.value === "manual" ? "manual" : "complimentary")}>
                <option value="manual">Manual (paid at desk)</option><option value="complimentary">Complimentary</option><option value="pay_link">Send pay link</option>
              </select>
            </Label>
            <Label className="grid gap-1.5">Guest email<Input name="email" type="email" required maxLength={254} /></Label>
            {source === "pay_link" ? <Label className="grid gap-1.5">License plate<Input name="plate" required maxLength={20} autoCapitalize="characters" /></Label> : <VehicleFields />}
            {source !== "pay_link" && <>
            <div className={mode === "overnight" ? "grid grid-cols-2 gap-2" : undefined}>
              <Label className="grid gap-1.5">Parking type
                <select className={selectClass} value={mode} onChange={(event) => {
                  const nextMode = event.target.value === "overnight" ? "overnight" : "hourly";
                  setMode(nextMode);
                  setQuantity(nextMode === "hourly" ? HOURLY_MIN_MINUTES : overnightDefault);
                }}>
                  {settings.hourlyEnabled && <option value="hourly">Hourly</option>}
                  {settings.overnightEnabled && <option value="overnight">Overnight</option>}
                </select>
              </Label>
              {mode === "overnight" && <Label className="grid gap-1.5">Duration
                <select className={selectClass} value={quantity} onChange={(event) => setQuantity(Number(event.target.value))}>
                  {settings.overnightDurations.map((duration) => <option key={duration} value={duration}>{formatDuration(duration, mode)}</option>)}
                </select>
              </Label>}
            </div>
            {mode === "hourly" && <fieldset>
              <legend className="mb-2 text-sm font-medium">Duration</legend>
              <HourlyDuration quantity={quantity} quickPickHours={Array.from(new Set([...([1, 2, 4, 8].filter(hours => hours <= settings.hourlyMaxHours)), settings.hourlyMaxHours]))} onChange={setQuantity} />
            </fieldset>}
            {source === "manual" && <AmountField />}
            <div className="rounded-md bg-muted px-3 py-2 text-sm">
              <span className="text-muted-foreground">Valid until</span>
              <p className="font-medium">{preview ? formatDateTime(preview.endsAt, settings.timezone) : "Choose a parking duration."}</p>
              {preview && source === "manual" && <p className="mt-1 text-muted-foreground">Parking rate total: {formatMoney(preview.amountCents)}</p>}
            </div>
            </>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <Button type="submit" disabled={(source !== "pay_link" && !preview) || pending}>{source === "pay_link" ? (pending ? "Sending..." : "Send pay link") : (pending ? "Creating..." : "Create permit")}</Button>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
