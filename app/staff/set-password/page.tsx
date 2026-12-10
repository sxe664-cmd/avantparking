import type { Metadata } from "next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { passwordValidationMessages, recoveryToken } from "@/lib/validation";
import styles from "../staff.module.css";
import { setPassword } from "./actions";
import { expiredLink, recoveryError } from "./link";

export const metadata: Metadata = {
  title: "Set password | Avant Parking",
  robots: { index: false, follow: false },
  referrer: "same-origin",
};

export default async function SetPasswordPage({ searchParams }: {
  searchParams: Promise<{ token_hash?: string | string[]; error?: string; passwordError?: string }>;
}) {
  const { token_hash, error, passwordError } = await searchParams;
  const token = recoveryToken.safeParse(token_hash);
  const message = Object.entries(recoveryError).find(([code]) => code === error)?.[1]
    ?? Object.values(passwordValidationMessages).find((text) => text === passwordError)
    ?? (token.success ? undefined : expiredLink);

  return (
    <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10`}>
      <section className="w-full max-w-sm space-y-4 rounded-xl border bg-card p-6 sm:p-8">
        <h1 className="text-2xl font-semibold tracking-tight">Set your staff password</h1>
        {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
        {token.success && (
          <form action={setPassword} className="grid gap-4">
            <input type="hidden" name="token_hash" value={token.data} />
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
            <Button type="submit" className="mt-1 h-10">Set password</Button>
          </form>
        )}
      </section>
    </main>
  );
}
