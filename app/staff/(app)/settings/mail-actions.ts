"use server";

import { reportIncident } from "@/lib/server/incidents";
import { revalidatePath } from "next/cache";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, saveMailAccount, sendTestEmail } from "@/lib/server/mail-account";
import type { ActionResult, MailAccount } from "@/lib/types";
import { mailAccountSchema } from "@/lib/validation";

export async function saveEmailAccount(form: FormData): Promise<ActionResult<MailAccount>> {
  return withStaff(async ({ userId }): Promise<ActionResult<MailAccount>> => {
    const parsed = mailAccountSchema.safeParse({
      login: form.get("login"),
      address: form.get("address"),
      senderName: form.get("senderName"),
      smtpKey: form.get("smtpKey") ?? undefined,
    });
    if (!parsed.success) {
      return { ok: false, error: "Check the highlighted fields and try again.", fieldErrors: parsed.error.flatten().fieldErrors };
    }
    try {
      const account = await saveMailAccount(parsed.data, userId);
      revalidatePath("/staff/settings");
      return { ok: true, data: { login: account.login, address: account.address, senderName: account.senderName, hasPassword: account.hasPassword } };
    } catch (error) {
      reportIncident({ kind: "settings_save_failed", error });
      return { ok: false, error: error instanceof AppError ? error.message : "Email settings could not be saved. Try again." };
    }
  });
}

export async function sendStaffTestEmail(): Promise<ActionResult> {
  return withStaff(async ({ email }): Promise<ActionResult> => {
    try {
      const account = await getMailAccount();
      if (!account?.hasPassword) return { ok: false, error: "Save your Brevo SMTP settings before sending a test email." };
      await sendTestEmail(email);
      return { ok: true };
    } catch (error) {
      // AppErrors are expected refusals; SMTP failures were already reported where they happened.
      if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
      return { ok: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
    }
  });
}
