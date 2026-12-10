"use client";

import { useActionState } from "react";
import { changePassword } from "@/app/staff/(app)/settings/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function PasswordForm() {
  const [result, action, pending] = useActionState(changePassword, null);
  return (
    <section aria-labelledby="password-heading" className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
      <h2 id="password-heading" className="text-lg font-semibold">Change password</h2>
      <form action={action} className="space-y-4">
        <fieldset disabled={pending} className="grid min-w-0 gap-4 sm:grid-cols-3">
          <div className="grid gap-2">
            <Label htmlFor="current-password">Current password</Label>
            <Input id="current-password" name="currentPassword" type="password" autoComplete="current-password" required />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-password">New password</Label>
            <Input id="new-password" name="password" type="password" autoComplete="new-password"
              required minLength={8} maxLength={72} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="confirm-password">Confirm password</Label>
            <Input id="confirm-password" name="confirmPassword" type="password" autoComplete="new-password"
              required maxLength={72} />
          </div>
        </fieldset>
        <Button type="submit" disabled={pending}>{pending ? "Changing password…" : "Change password"}</Button>
        {result?.ok && <p role="status" className="text-sm text-success">Your password was changed.</p>}
        {result?.ok === false && <p role="alert" className="text-sm text-destructive">{result.error}</p>}
      </form>
    </section>
  );
}
