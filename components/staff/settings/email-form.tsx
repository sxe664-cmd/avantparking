"use client";

import { useState, useTransition, type FormEvent } from "react";
import { saveEmailAccount, sendStaffTestEmail } from "@/app/staff/(app)/settings/mail-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { PropertyMailAccount as MailAccount } from "@/lib/server/mail-account";
import type { ActionResult } from "@/lib/types";

export function EmailForm({ account, staffEmail, loadError, propertyName }: {
  account: MailAccount | null;
  staffEmail: string;
  loadError?: string;
  propertyName?: string;
}) {
  const [savedAccount, setSavedAccount] = useState(account);
  const [saveResult, setSaveResult] = useState<Awaited<ReturnType<typeof saveEmailAccount>> | null>(null);
  const [testResult, setTestResult] = useState<ActionResult | null>(null);
  const [saving, startSave] = useTransition();
  const [testing, startTest] = useTransition();
  const errors = saveResult?.ok === false ? saveResult.fieldErrors : undefined;
  const configured = savedAccount?.hasPassword;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || testing) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaveResult(null);
    setTestResult(null);
    startSave(async () => {
      try {
        const result = await saveEmailAccount(data);
        setSaveResult(result);
        if (result.ok && result.data) {
          setSavedAccount(result.data);
          const key = form.elements.namedItem("smtpKey");
          if (key instanceof HTMLInputElement) key.value = "";
        }
      } catch {
        setSaveResult({ ok: false, error: "The save response was interrupted. Try again." });
      }
    });
  }

  function testEmail() {
    if (saving || testing) return;
    setTestResult(null);
    startTest(async () => {
      try {
        const result = await sendStaffTestEmail();
        setTestResult(result);
        setSavedAccount(current => current && { ...current, healthy: result.healthy });
      } catch {
        setTestResult({ ok: false, error: "The test response was interrupted. Check your inbox before trying again." });
      }
    });
  }

  return (
    <section aria-labelledby="email-heading" className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
      <div className="space-y-1">
        <h2 id="email-heading" className="text-lg font-semibold">Email sending</h2>
        <p className="text-sm text-muted-foreground">Send guest confirmations and parking notices through Brevo.</p>
      </div>
      {loadError ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{loadError}</p>
      ) : !configured ? (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 text-sm text-warning">Not set up yet: guests will not receive emails.</p>
      ) : !savedAccount.healthy && (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 text-sm text-warning">Email sending has not been confirmed. Guests may not receive emails.</p>
      )}
      <form method="post" noValidate onSubmit={submit} onChange={() => { setSaveResult(null); setTestResult(null); }}>
        <fieldset disabled={saving || testing || !!loadError} className="min-w-0 space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            {([["login", "Brevo SMTP login", "off"], ["address", "Sender email", "email"],
              ["senderName", "Sender name", "organization"], ["replyTo", "Reply-to email", "email"]] as const).map(([name, label, autoComplete]) => (
              <div key={name} className="min-w-0 space-y-2">
                <Label htmlFor={`mail-${name}`}>{label}</Label>
                <Input id={`mail-${name}`} name={name} type={(name === "address" || name === "replyTo") ? "email" : "text"}
                  placeholder={name === "replyTo" ? "Same as sender email" : undefined}
                  defaultValue={account?.[name] ?? (name === "senderName" && propertyName ? `${propertyName} Parking` : "")} autoComplete={autoComplete}
                  aria-invalid={!!errors?.[name]?.length} aria-describedby={errors?.[name]?.length ? `mail-${name}-error` : undefined} />
                {errors?.[name]?.[0] && <p id={`mail-${name}-error`} className="text-sm text-destructive">{errors[name][0]}</p>}
              </div>
            ))}
          </div>
          <div className="space-y-2">
            <Label htmlFor="mail-key">Brevo SMTP key</Label>
            <Input id="mail-key" name="smtpKey" type="password" autoComplete="new-password"
              aria-invalid={!!errors?.smtpKey?.length} aria-describedby="mail-key-hint mail-key-error" />
            <p id="mail-key-hint" className="text-sm text-muted-foreground">
              {configured ? "A key is saved. Leave it blank to keep it, or re-enter it to change the sender email." : "Enter an SMTP key to set up email."}
            </p>
            <p id="mail-key-error" className="text-sm text-destructive">{errors?.smtpKey?.[0]}</p>
          </div>
          <p className="text-sm text-muted-foreground">
            Find the login and create an SMTP key in Brevo &gt; Settings &gt; SMTP &amp; API.
            Verify the sender in Brevo and turn off blocking of unknown IPs for SMTP keys in Settings &gt; Security &gt; Authorized IPs.
            <br />
            <a href="https://app.brevo.com/settings/keys/smtp" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">Find your SMTP login and key in Brevo</a>
            <br />
            To verify your sender address, open Senders, Domains &amp; Dedicated IPs in Brevo.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit">{saving ? "Saving…" : "Save email settings"}</Button>
            {saveResult?.ok && (saveResult.testError
              ? <p role="alert" className="text-sm text-destructive">Email settings saved. The test email failed. {saveResult.testError}</p>
              : <p role="status" className="text-sm text-success">Email settings saved. Brevo accepted the test email. Check your inbox.</p>)}
          </div>
        </fieldset>
        {saveResult?.ok === false && <p role="alert" className="mt-3 text-sm text-destructive">{saveResult.error}</p>}
      </form>
      <div className="space-y-3 border-t pt-5">
        <p className="break-words text-sm text-muted-foreground">Test the saved settings. The email goes only to your staff address: <span className="font-medium text-foreground">{staffEmail}</span>.</p>
        <Button type="button" variant="outline" disabled={!configured || saving || testing || !!loadError} onClick={testEmail}>
          {testing ? "Sending…" : "Send test email"}
        </Button>
        <p role="status" className="text-sm text-success">{testResult?.ok && `Test email sent to ${staffEmail}. Check your inbox. If nothing arrives within a minute, check that the sender email is verified in Brevo.`}</p>
        {testResult?.ok === false && <p role="alert" className="text-sm text-destructive">{testResult.error}</p>}
      </div>
    </section>
  );
}
