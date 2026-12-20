import Image from "next/image";
import Link from "next/link";
import { z } from "zod";
import avantStayLogo from "@/components/guest/avantstay-logo.png";
import { ResendForm } from "../forms";
import styles from "../../staff.module.css";

export default async function CheckEmailPage({ searchParams }: { searchParams: Promise<{ email?: string; error?: string }> }) {
  const { email, error } = await searchParams;
  const parsed = z.string().email().max(254).safeParse(email);
  return (
    <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10`}>
      <section className="w-full max-w-sm rounded-xl border bg-card p-6 sm:p-8">
        <Image src={avantStayLogo} alt="AvantStay" unoptimized className="mb-5 h-auto w-20" />
        <h1 className="text-2xl font-semibold tracking-tight">{parsed.success ? "Check your inbox" : "Request a confirmation email"}</h1>
        {error === "confirmation" && <p role="alert" className="mt-3 text-sm text-destructive">This confirmation link is invalid or has expired.</p>}
        <p className="mt-2 mb-6 text-sm text-muted-foreground">
          {parsed.success ? <>We sent a confirmation link to <strong className="break-all text-foreground">{parsed.data}</strong>. Open the link to finish setting up your account.</> : "Enter your work email to receive a new confirmation link."}
        </p>
        <ResendForm email={parsed.success ? parsed.data : undefined} />
        <Link href="/staff/signup" className="mt-4 block text-center text-sm font-medium underline underline-offset-4">Change email</Link>
        <Link href="/staff/login" className="mt-4 block text-center text-sm text-muted-foreground underline underline-offset-4">Sign in</Link>
      </section>
    </main>
  );
}
