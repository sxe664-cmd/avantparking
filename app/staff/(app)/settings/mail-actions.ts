"use server";

import { reportIncident } from "@/lib/server/incidents";
import { revalidatePath } from "next/cache";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, saveMailAccount, sendTestEmail, type PropertyMailAccount } from "@/lib/server/mail-account";
import { mailAccountSchema } from "@/lib/validation";
import type { ActionResult } from "@/lib/types";


export async function saveEmailAccount(form: FormData): Promise<ActionResult<PropertyMailAccount>> {
  return withStaff(async ({ userId, email }): Promise<ActionResult<PropertyMailAccount>> => {
    const parsed = mailAccountSchema.extend({ senderName: mailAccountSchema.shape.senderName.optional(), replyTo: mailAccountSchema.shape.address.optional() }).safeParse({
      login: form.get("login"),
      replyTo: form.get("replyTo") || form.get("address"),
      address: form.get("address"),
      senderName: form.get("senderName") || undefined,
      smtpKey: form.get("smtpKey") ?? undefined,
    });
    if (!parsed.success) {
      return { ok: false, error: "Check the highlighted fields and try again.", fieldErrors: parsed.error.flatten().fieldErrors };
    }
    try {
      const account = await saveMailAccount(parsed.data, userId);
      await sendTestEmail(email);
      revalidatePath("/staff/settings");
      return { ok: true, data: { login: account.login, address: account.address, senderName: account.senderName, replyTo: account.replyTo, hasPassword: account.hasPassword } };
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
