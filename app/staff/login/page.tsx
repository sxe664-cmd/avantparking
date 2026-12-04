import { ParkingSquare } from "lucide-react";
import { LoginForm, SignOutButton } from "@/components/staff/auth-forms";
import { authConfigurationMessage, supabaseKey, supabaseUrl } from "@/lib/supabase/config";

export default async function LoginPage({ searchParams }: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = await searchParams;
  const configured = Boolean(supabaseUrl && supabaseKey);
  const denied = reason === "unauthorized";
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10">
      <section className="w-full max-w-sm rounded-xl border bg-card p-6 sm:p-8">
        <ParkingSquare aria-hidden="true" className="mb-5 size-8" />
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
      </section>
    </main>
  );
}
