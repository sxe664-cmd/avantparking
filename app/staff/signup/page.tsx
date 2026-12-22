import Link from "next/link";
import { SignupForm } from "./forms";
import { SetupFrame } from "../setup/frame";

export default async function SignupPage({ searchParams }: { searchParams: Promise<{ error?: string; email?: string }> }) {
  const { error, email } = await searchParams;
  return (
    <SetupFrame step="account" description="Use your work email to manage parking at your property.">
      {error === "confirmation" && <p role="alert" className="text-sm text-destructive">This confirmation link is invalid or has expired. <Link href="/staff/signup/check-email" className="underline underline-offset-4">Request another email.</Link></p>}
      <SignupForm email={email ?? ""} />
      <p className="text-sm text-muted-foreground">
        Already have an account? <Link href="/staff/login" className="font-medium underline underline-offset-4">Sign in</Link>
      </p>
    </SetupFrame>
  );
}
