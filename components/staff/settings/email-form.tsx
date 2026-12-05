"use client";

import { useState, useTransition, type FormEvent } from "react";
import { saveEmailAccount, sendStaffTestEmail } from "@/app/staff/(app)/settings/mail-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ActionResult, MailAccount } from "@/lib/types";

export function EmailForm({ account, staffEmail, loadError }: {
  account: MailAccount | null;
  staffEmail: string;
  loadError?: string;
}) {
  const [savedAccount, setSavedAccount] = useState(account);
  const [saveResult, setSaveResult] = useState<ActionResult<MailAccount> | null>(null);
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
          const password = form.elements.namedItem("appPassword");
          if (password instanceof HTMLInputElement) password.value = "";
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
        setTestResult(await sendStaffTestEmail());
      } catch {
        setTestResult({ ok: false, error: "The test response was interrupted. Check your inbox before trying again." });
      }
    });
  }

  return (
    <section aria-labelledby="email-heading" className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
      <div className="space-y-1">
        <h2 id="email-heading" className="text-lg font-semibold">Email sending</h2>
        <p className="text-sm text-muted-foreground">Send guest confirmations and parking notices from the hotel’s Gmail account.</p>
      </div>
      {loadError ? (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{loadError}</p>
      ) : !configured && (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 text-sm text-warning">Not set up yet: guests will not receive emails.</p>
      )}
      <form method="post" noValidate onSubmit={submit} onChange={() => { setSaveResult(null); setTestResult(null); }}>
        <fieldset disabled={saving || testing || !!loadError} className="min-w-0 space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            {(["address", "senderName"] as const).map((name) => (
              <div key={name} className="min-w-0 space-y-2">
                <Label htmlFor={`mail-${name}`}>{name === "address" ? "Gmail address" : "Sender name"}</Label>
                <Input id={`mail-${name}`} name={name} type={name === "address" ? "email" : "text"}
                  defaultValue={account?.[name] ?? ""} autoComplete={name === "address" ? "email" : "organization"}
                  aria-invalid={!!errors?.[name]?.length} aria-describedby={errors?.[name]?.length ? `mail-${name}-error` : undefined} />
                {errors?.[name]?.[0] && <p id={`mail-${name}-error`} className="text-sm text-destructive">{errors[name][0]}</p>}
              </div>
            ))}
          </div>
          <div className="space-y-2">
            <Label htmlFor="mail-password">App password</Label>
            <Input id="mail-password" name="appPassword" type="password" autoComplete="new-password"
              aria-invalid={!!errors?.appPassword?.length} aria-describedby="mail-password-hint mail-password-error" />
            <p id="mail-password-hint" className="text-sm text-muted-foreground">
              {configured ? "A password is saved. Leave blank to keep it." : "Use a Google app password, not your normal Gmail password."}
            </p>
            <p id="mail-password-error" className="text-sm text-destructive">{errors?.appPassword?.[0]}</p>
          </div>
          <p className="text-sm text-muted-foreground">
            We recommend a dedicated parking Gmail account. Turn on 2-Step Verification, then{" "}
            <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline underline-offset-4">create an app password</a>.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit">{saving ? "Saving…" : "Save email settings"}</Button>
            {saveResult?.ok && <p role="status" className="text-sm text-success">Email settings saved.</p>}
          </div>
        </fieldset>
        {saveResult?.ok === false && <p role="alert" className="mt-3 text-sm text-destructive">{saveResult.error}</p>}
      </form>
      <div className="space-y-3 border-t pt-5">
        <p className="break-words text-sm text-muted-foreground">Test the saved settings. The email goes only to your staff address: <span className="font-medium text-foreground">{staffEmail}</span>.</p>
        <Button type="button" variant="outline" disabled={!configured || saving || testing || !!loadError} onClick={testEmail}>
          {testing ? "Sending…" : "Send test email"}
        </Button>
        <p role="status" className="text-sm text-success">{testResult?.ok && `Test email sent to ${staffEmail}. Check your inbox.`}</p>
        {testResult?.ok === false && <p role="alert" className="text-sm text-destructive">{testResult.error}</p>}
      </div>
    </section>
  );
}
