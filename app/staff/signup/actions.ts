"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { createPendingAuthClient } from "@/lib/supabase/server";
import { workEmailError } from "@/lib/server/auth";

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const unavailable = "Your confirmation email could not be sent. Try again shortly.";

type SignupState = { name: string; email: string; error: string };

function confirmationUrl() {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site || !URL.canParse(site)) return undefined;
  const base = new URL(site);
  return base.protocol === "https:" || base.protocol === "http:" ? new URL("/staff/confirm", base).href : undefined;
}

export async function signUp(_previous: SignupState, form: FormData): Promise<SignupState> {
  const rawName = form.get("name");
  const rawEmail = form.get("email");
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const email = typeof rawEmail === "string" ? rawEmail.trim().slice(0, 254) : "";
  const password = form.get("password");
  const fail = (error: string) => ({ name, email, error });
  const parsed = emailSchema.safeParse(rawEmail);
  if (!name) return fail("Enter your name.");
  if (name.length > 160) return fail("Use 160 characters or fewer for your name.");
  if (!parsed.success) return fail("Enter a valid email address.");
  const domainError = workEmailError(parsed.data);
  if (domainError) return fail(domainError);
  if (typeof password !== "string" || password.length < 8) return fail("Use at least 8 characters.");
  if (password.length > 72) return fail("Use 72 characters or fewer.");

  const { client } = await createPendingAuthClient();
  const emailRedirectTo = confirmationUrl();
  if (!client || !emailRedirectTo) return fail(unavailable);
  const { data, error } = await client.auth.signUp({
    email: parsed.data, password, options: { data: { name }, emailRedirectTo },
  });
  if (error?.code === "user_already_exists" || error?.code === "email_exists" || data.user?.identities?.length === 0) {
    return fail("That email already has an account. Sign in instead.");
  }
  if (error?.code === "weak_password") return fail("Choose a stronger password.");
  if (error || !data.user || data.session) return fail(unavailable);
  redirect(`/staff/signup/check-email?${new URLSearchParams({ email: parsed.data })}`);
}

export async function resendConfirmation(_previous: string, form: FormData): Promise<string> {
  const parsed = emailSchema.safeParse(form.get("email"));
  if (!parsed.success) return "Enter a valid email address.";
  const domainError = workEmailError(parsed.data);
  if (domainError) return domainError;
  const { client } = await createPendingAuthClient();
  const emailRedirectTo = confirmationUrl();
  if (!client || !emailRedirectTo) return unavailable;
  const { error } = await client.auth.resend({ type: "signup", email: parsed.data, options: { emailRedirectTo } });
  return error ? unavailable : "Confirmation email sent. Check your inbox.";
}
