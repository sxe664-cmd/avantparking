import Link from "next/link";
import { z } from "zod";
import { ResendForm } from "../forms";
import { SetupFrame } from "../../setup/frame";

export default async function CheckEmailPage({ searchParams }: { searchParams: Promise<{ email?: string; error?: string }> }) {
  const { email, error } = await searchParams;
  const parsed = z.string().email().max(254).safeParse(email);
  return (
    <SetupFrame step="inbox" title={parsed.success ? "Check your inbox" : "Request a confirmation email"}>
      {error === "confirmation" && <p role="alert" className="text-sm text-destructive">This confirmation link is invalid or has expired.</p>}
      <p className="text-sm text-muted-foreground">
        {parsed.success ? <>We sent a confirmation link to <strong className="break-all text-foreground">{parsed.data}</strong>. Open the link to finish setting up your account.</> : "Enter your work email to receive a new confirmation link."}
      </p>
      <ResendForm email={parsed.success ? parsed.data : undefined} />
      <Link href="/staff/signup" className="block text-center text-sm font-medium underline underline-offset-4">Change email</Link>
      <Link href="/staff/login" className="block text-center text-sm text-muted-foreground underline underline-offset-4">Sign in</Link>
    </SetupFrame>
  );
}
