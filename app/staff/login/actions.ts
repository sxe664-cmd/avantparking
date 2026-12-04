"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { authConfigurationMessage } from "@/lib/supabase/config";
import { createAuthClient } from "@/lib/supabase/server";

const credentials = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1),
});

export async function signIn(_previous: { email: string; error: string }, form: FormData) {
  const rawEmail = form.get("email");
  const email = typeof rawEmail === "string" ? rawEmail.slice(0, 254) : "";
  const client = await createAuthClient(true);
  if (!client) return { email, error: authConfigurationMessage };
  const parsed = credentials.safeParse({ email: rawEmail, password: form.get("password") });
  if (!parsed.success) return { email, error: "Enter a valid email and your password." };

  const { error } = await client.auth.signInWithPassword(parsed.data);
  if (error) {
    const message = error.code === "invalid_credentials"
      ? "That email and password did not match."
      : error.code === "email_not_confirmed"
        ? "Confirm your email before signing in."
        : error.status === 429
          ? "Too many sign-in attempts. Wait a moment and try again."
          : "Sign-in is temporarily unavailable. Try again shortly.";
    return { email, error: message };
  }
  redirect("/staff");
}

export async function signOut() {
  const client = await createAuthClient(true);
  if (!client) return authConfigurationMessage;
  const { error } = await client.auth.signOut({ scope: "local" });
  if (error && error.name !== "AuthSessionMissingError") return "Sign-out failed. Try again.";
  redirect("/staff/login");
}
