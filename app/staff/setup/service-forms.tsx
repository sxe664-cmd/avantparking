"use client";

import { useActionState } from "react";
import Link from "next/link";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveSetupPayments } from "./actions";
import { setupStep } from "./steps";
import { SetupActions, SetupBack } from "./setup-actions";

// Credentials stay in this tab's memory so Back keeps values without saving secrets to browser storage.
const drafts = new Map<string, Record<string, string>>();
export function SetupServiceForm({ step, draftKey }: { step: "payments"; draftKey: string }) {
  const [error, action, pending] = useActionState(saveSetupPayments, "");
  const key = `${draftKey}-${step}`;
  const fields = [["secretKey", "Stripe secret key", "password"]];
  return <form action={action} className="grid gap-4" onChange={event => {
    drafts.set(key, Object.fromEntries(new FormData(event.currentTarget).entries()) as Record<string, string>);
  }}>
    {fields.map(([name, label, type]) => <div key={name} className="grid gap-2">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} type={type} autoComplete={type === "password" ? "new-password" : "off"} defaultValue={drafts.get(key)?.[name] ?? ""} required />
    </div>)}
    <p className="-mt-2 text-xs text-muted-foreground">Starts with sk_ or rk_. <a href="https://dashboard.stripe.com/apikeys" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Where do I find this?</a></p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <SetupActions back={<SetupBack href="/staff/setup?step=lot" />}>
      <Button asChild variant="ghost"><Link href={setupStep("sign").href}>Skip for now</Link></Button>
      <Button type="submit" disabled={pending}>{pending ? "Checking…" : "Save and check"}</Button>
    </SetupActions>
  </form>;
}

export function PrintSetupSign() {
  return <Button type="button" variant="outline" onClick={() => window.print()}>
    <Printer aria-hidden="true" />
    Print sign
  </Button>;
}
