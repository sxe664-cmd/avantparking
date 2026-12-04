"use client";

import { useActionState, useState } from "react";
import { signIn, signOut } from "@/app/staff/login/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginForm() {
  const [state, action, pending] = useActionState(signIn, { email: "", error: "" });
  const [email, setEmail] = useState<string | null>(null);
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="staff-email">Email</Label>
        <Input id="staff-email" name="email" type="email" autoComplete="username" value={email ?? state.email}
          onChange={(event) => setEmail(event.target.value)} required maxLength={254} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="staff-password">Password</Label>
        <Input id="staff-password" name="password" type="password" autoComplete="current-password" required />
      </div>
      {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <Button type="submit" disabled={pending} className="mt-1 h-10">{pending ? "Signing in…" : "Sign in"}</Button>
    </form>
  );
}

export function SignOutButton({ compact = false }: { compact?: boolean }) {
  const [error, action, pending] = useActionState<string>(signOut, "");
  return (
    <form action={action} className={compact ? "relative ml-auto shrink-0" : undefined}>
      <Button type="submit" variant="outline" size={compact ? "sm" : "default"} disabled={pending}>
        {pending ? "Signing out…" : "Sign out"}
      </Button>
      {error && (
        <p role="alert" className={compact
          ? "absolute right-0 z-10 mt-2 w-52 rounded-md border bg-card p-2 text-sm text-destructive"
          : "mt-2 text-sm text-destructive"}>{error}</p>
      )}
    </form>
  );
}
