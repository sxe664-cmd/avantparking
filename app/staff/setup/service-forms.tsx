"use client";

import { useActionState } from "react";
import Link from "next/link";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveSetupPayments, saveSetupEmail } from "./actions";
import { previousSetupStep, setupStep } from "./steps";

// Credentials stay in this tab's memory so Back keeps values without saving secrets to browser storage.
const drafts = new Map<string, Record<string, string>>();
export function SetupServiceForm({ step, draftKey }: { step: "payments" | "email"; draftKey: string }) {
  const [error, action, pending] = useActionState(step === "payments" ? saveSetupPayments : saveSetupEmail, "");
  const key = `${draftKey}-${step}`;
  const fields = step === "payments" ? [["secretKey", "Stripe secret key", "password"]] : [
    ["login", "Brevo SMTP login", "text"], ["smtpKey", "SMTP key", "password"], ["address", "Sender address", "email"],
  ];
  return <form action={action} className="grid gap-4" onChange={event => {
    drafts.set(key, Object.fromEntries(new FormData(event.currentTarget).entries()) as Record<string, string>);
  }}>
    {fields.map(([name, label, type]) => <div key={name} className="grid gap-2">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} type={type} autoComplete={type === "password" ? "new-password" : "off"} defaultValue={drafts.get(key)?.[name] ?? ""} required />
    </div>)}
    <a href={step === "payments" ? "https://dashboard.stripe.com/apikeys" : "https://app.brevo.com/settings/keys/smtp"} target="_blank" rel="noopener noreferrer" className="text-sm underline">{step === "payments" ? "Where do I find this?" : "Where do I find these?"}</a>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="submit" disabled={pending}>{pending ? "Checking..." : step === "payments" ? "Save and check" : "Save and send a test"}</Button>
    <Button asChild variant="outline"><Link href={setupStep(step === "payments" ? "email" : "sign").href}>Skip for now</Link></Button>
    <Button asChild variant="outline"><Link href={step === "payments" ? "/staff/setup?step=lot" : previousSetupStep(step).href}>Back</Link></Button>
  </form>;
}

export function PrintSetupSign() {
  return <Button type="button" variant="outline" onClick={() => window.print()}>
    <Printer aria-hidden="true" />
    Print sign
  </Button>;
}
