import { SetupProgress } from "../setup/progress";
import Image from "next/image";
import Link from "next/link";
import avantStayLogo from "@/components/guest/avantstay-logo.png";
import { SignupForm } from "./forms";
import styles from "../staff.module.css";

export default async function SignupPage({ searchParams }: { searchParams: Promise<{ error?: string; email?: string }> }) {
  const { error, email } = await searchParams;
  return (
    <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10`}>
      <section className="w-full max-w-sm rounded-xl border bg-card p-6 sm:p-8">
        <Image src={avantStayLogo} alt="AvantStay" unoptimized className="mb-5 h-auto w-20" />
        <SetupProgress step="account" />
        <h1 className="text-2xl font-semibold tracking-tight">Create your account</h1>
        <p className="mt-2 mb-6 text-sm text-muted-foreground">Use your work email to manage parking at your property.</p>
        {error === "confirmation" && <p role="alert" className="mb-4 text-sm text-destructive">This confirmation link is invalid or has expired.  <Link href="/staff/signup/check-email" className="underline underline-offset-4">Request another email.</Link></p>}
        <SignupForm email={email ?? ""} />
        <p className="mt-4 text-sm text-muted-foreground">
          Already have an account? <Link href="/staff/login" className="font-medium underline underline-offset-4">Sign in</Link>
        </p>
      </section>
    </main>
  );
}
