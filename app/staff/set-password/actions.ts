"use server";

import { redirect } from "next/navigation";
import { isVerifiedWorkUser } from "@/lib/server/auth";
import { createPendingAuthClient } from "@/lib/supabase/server";
import { newPassword, recoveryToken } from "@/lib/validation";

const page = "/staff/set-password";

export async function setPassword(form: FormData): Promise<never> {
  const token = recoveryToken.safeParse(form.get("token_hash"));
  if (!token.success) redirect(page);
  const retry = new URLSearchParams({ token_hash: token.data });
  const parsed = newPassword.safeParse({
    password: form.get("password"),
    confirmPassword: form.get("confirmPassword"),
  });
  if (!parsed.success) {
    retry.set("passwordError", parsed.error.issues[0].message);
    redirect(`${page}?${retry}`);
  }

  const { client, saveSession } = await createPendingAuthClient();
  if (!client) redirect(`${page}?${retry}&error=unavailable`);
  const { data, error } = await client.auth.verifyOtp({ token_hash: token.data, type: "recovery" });
  if (error?.code === "otp_expired") redirect(page);
  if (error) redirect(`${page}?${retry}&error=unavailable`);
  if (!data.user || !data.session) redirect(page);

  let destination = `${page}?error=update_failed`;
  try {
    if (!isVerifiedWorkUser(data.user)) {
      destination = `${page}?error=unauthorized`;
    } else {
      const { error: updateError } = await client.auth.updateUser({ password: parsed.data.password });
      if (updateError) {
        if (updateError.code === "weak_password" || updateError.code === "same_password") {
          destination = `${page}?error=${updateError.code}`;
        }
      } else {
        destination = "/staff";
      }
    }
  } catch {
    // Keep the recovery session private when Auth or the work-email configuration fails.
  }
  if (destination === "/staff") saveSession();
  else await client.auth.signOut({ scope: "local" }).catch(() => {});
  return redirect(destination);
}
