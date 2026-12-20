import { NextResponse } from "next/server";
import { createPendingAuthClient } from "@/lib/supabase/server";
import { isVerifiedWorkUser } from "@/lib/server/auth";
import { recoveryToken } from "@/lib/validation";

export async function GET(request: Request) {
  const redirectTo = (path: string) => NextResponse.redirect(new URL(path, request.url));
  const parsed = recoveryToken.safeParse(new URL(request.url).searchParams.get("token_hash"));
  if (!parsed.success) return redirectTo("/staff/signup/check-email?error=confirmation");
  const { client, saveSession } = await createPendingAuthClient();
  if (!client) return redirectTo("/staff/signup/check-email?error=confirmation");
  const { data, error } = await client.auth.verifyOtp({ token_hash: parsed.data, type: "email" });
  if (error || !data.session || !data.user) return redirectTo("/staff/signup/check-email?error=confirmation");
  if (!isVerifiedWorkUser(data.user)) {
    await client.auth.signOut({ scope: "local" }).catch(() => {});
    return redirectTo("/staff/login?reason=unauthorized");
  }
  saveSession();
  return redirectTo("/staff/setup");
}
