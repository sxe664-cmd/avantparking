import Image from "next/image";
import Link from "next/link";
import avantStayLogo from "@/components/guest/avantstay-logo.png";
import { LoginForm, SignOutButton } from "@/components/staff/auth-forms";
import { authConfigurationMessage, supabaseKey, supabaseUrl } from "@/lib/supabase/config";
import styles from "../staff.module.css";

export default async function LoginPage({ searchParams }: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = await searchParams;
  const configured = Boolean(supabaseUrl && supabaseKey);
  const denied = reason === "unauthorized";
  return (
    <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10`}>
      <section className="w-full max-w-sm rounded-xl border bg-card p-6 sm:p-8">
        <Image src={avantStayLogo} alt="AvantStay" unoptimized className="mx-auto mb-5 block h-auto w-20" />
        <h1 className="text-2xl font-semibold tracking-tight">Staff sign in</h1>
        <p className="mt-2 mb-6 text-sm text-muted-foreground">Manage hotel parking permits and payments.</p>
        {!configured ? (
          <p role="alert" className="rounded-md border bg-muted p-3 text-sm">{authConfigurationMessage}</p>
        ) : denied ? (
          <div className="grid gap-4">
            <p role="alert" className="text-sm text-destructive">This account is not authorized to access staff parking. Sign out to use another account.</p>
            <SignOutButton />
          </div>
        ) : <LoginForm />}
        {configured && !denied && (
          <div className="mt-4 space-y-2 text-sm text-muted-foreground">
            <p>New to Avant Parking? <Link href="/staff/signup" className="font-medium underline underline-offset-4">Create an account</Link></p>
            <p>Forgot your password? Ask your administrator for a recovery link.</p>
          </div>
        )}
      </section>
    </main>
  );
}
