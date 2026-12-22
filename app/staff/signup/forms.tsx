"use client";

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resendConfirmation, signUp } from "./actions";

export function SignupForm({ email: initialEmail }: { email: string }) {
  const [state, action, pending] = useActionState(signUp, { name: "", email: initialEmail, error: "" });
  const [name, setName] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="staff-name">Name</Label>
        <Input id="staff-name" name="name" autoComplete="name" required maxLength={160} value={name ?? state.name}
          onChange={event => setName(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="staff-email">Work email</Label>
        <Input id="staff-email" name="email" type="email" autoComplete="email" required maxLength={254}
          value={email ?? state.email} onChange={event => setEmail(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="staff-password">Password</Label>
        <Input id="staff-password" name="password" type="password" autoComplete="new-password" required maxLength={72} />
        <p className="text-xs text-muted-foreground">8-character minimum.</p>
      </div>
      {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <Button type="submit" disabled={pending} className="mt-1 h-10">{pending ? "Creating account…" : "Create account"}</Button>
    </form>
  );
}

export function ResendForm({ email }: { email?: string }) {
  const [message, action, pending] = useActionState(resendConfirmation, "");
  return (
    <form action={action} className="grid gap-3">
      {email ? <input type="hidden" name="email" value={email} /> : (
        <div className="grid gap-2">
          <Label htmlFor="resend-email">Work email</Label>
          <Input id="resend-email" name="email" type="email" autoComplete="email" required maxLength={254} />
        </div>
      )}
      <Button type="submit" variant="outline" disabled={pending}>{pending ? "Sending…" : "Resend confirmation email"}</Button>
      {message && <p role="status" className="text-sm">{message}</p>}
    </form>
  );
}
