"use server";

import { reportIncident } from "@/lib/server/incidents";
import { revalidatePath } from "next/cache";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, saveMailAccount, sendTestEmail, type PropertyMailAccount } from "@/lib/server/mail-account";
import { mailAccountSchema } from "@/lib/validation";
import type { ActionResult } from "@/lib/types";


type SaveEmailResult = Extract<ActionResult, { ok: false }> | { ok: true; data: PropertyMailAccount; testError?: string };

export async function saveEmailAccount(form: FormData): Promise<SaveEmailResult> {
  return withStaff(async ({ userId, email }): Promise<SaveEmailResult> => {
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
    let account: PropertyMailAccount;
    try {
      account = await saveMailAccount(parsed.data, userId);
    } catch (error) {
      reportIncident({ kind: "settings_save_failed", error });
      return { ok: false, error: error instanceof AppError ? error.message : "Email settings could not be saved. Try again." };
    }
    const data = { login: account.login, address: account.address, senderName: account.senderName, replyTo: account.replyTo, hasPassword: account.hasPassword };
    const test = await testEmail(email);
    revalidatePath("/staff/settings");
    return test.ok ? { ok: true, data } : { ok: true, data, testError: test.error };
  });
}

async function testEmail(email: string): Promise<ActionResult> {
  try {
    await sendTestEmail(email);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
    return { ok: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
  }
}

export async function sendStaffTestEmail(): Promise<ActionResult> {
  return withStaff(async ({ email }): Promise<ActionResult> => {
    try {
      const account = await getMailAccount();
      if (!account?.hasPassword) return { ok: false, error: "Save your Brevo SMTP settings before sending a test email." };
      return await testEmail(email);
    } catch (error) {
      // AppErrors are expected refusals; SMTP failures were already reported where they happened.
      if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
      return { ok: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
    }
  });
}
