"use client";

import { useState, useTransition, type FormEvent } from "react";
import { savePaymentAccount } from "@/app/staff/(app)/settings/payment-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { StripeAccountStatus } from "@/lib/server/stripe-account";
import type { ActionResult } from "@/lib/types";

export function PaymentsForm({ account }: { account: StripeAccountStatus | null }) {
  const [saved, setSaved] = useState(account);
  const [result, setResult] = useState<ActionResult<StripeAccountStatus> | null>(null);
  const [saving, startSave] = useTransition();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setResult(null);
    startSave(async () => {
      try {
        const response = await savePaymentAccount(data);
        setResult(response);
        if (response.ok && response.data) { setSaved(response.data); form.reset(); }
      } catch { setResult({ ok: false, error: "The save response was interrupted. Try again." }); }
    });
  }
  return <section aria-labelledby="payments-heading" className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
    <h2 id="payments-heading" className="text-lg font-semibold">Payments</h2>
    <div role="status">
      <Badge className={`max-w-full whitespace-normal text-sm ${saved?.chargesEnabled
        ? "bg-success/10 text-success" : "bg-warning/10 text-warning"}`}>
        {saved?.chargesEnabled ? `${saved.livemode ? "Live" : "Test mode"} \u00b7 Taking payments` : `${saved ? `${saved.livemode ? "Live" : "Test mode"} \u00b7 ` : ""}Not taking payments: ${!saved
          ? "Connect your Stripe account."
          : saved.detailsReason === "Webhook not registered yet"
          ? "Completing the payment connection. We retry within five minutes."
          : saved.detailsReason === "requirements.pending_verification"
          ? "Stripe is reviewing your account. Check your Stripe dashboard."
          : "Complete the account requirements in your Stripe dashboard."}`}
      </Badge>
    </div>
    <form method="post" onSubmit={submit} className="space-y-4">
      <fieldset disabled={saving} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="stripe-secret-key">Stripe secret key</Label>
          <Input id="stripe-secret-key" name="secretKey" type="password" autoComplete="new-password" required />
          <p className="text-sm text-muted-foreground">Copy a secret or restricted key from your Stripe dashboard. Test and live keys are supported. Your saved key is never shown.</p>
        </div>
        {saved && <p className="text-sm text-muted-foreground">After the first Stripe order, this property must keep the same Stripe account. You can replace its key. Contact support to switch accounts.</p>}
        <Button type="submit">{saving ? "Saving..." : "Save payment settings"}</Button>
      </fieldset>
      {result?.ok && <p role="status" className="text-sm text-success">Payment settings saved.</p>}
      {result?.ok === false && <p role="alert" className="text-sm text-destructive">{result.error}</p>}
    </form>
  </section>;
}
