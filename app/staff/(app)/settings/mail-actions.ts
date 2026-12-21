"use server";

import { reportIncident } from "@/lib/server/incidents";
import { revalidatePath } from "next/cache";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, getMailAccountHealth, saveMailAccount, sendTestEmail, type PropertyMailAccount } from "@/lib/server/mail-account";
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
      if (error instanceof AppError) {
        return error.code === "mail_password_required"
          ? { ok: false, error: error.message, fieldErrors: { smtpKey: [error.message] } }
          : { ok: false, error: error.message };
      }
      reportIncident({ kind: "settings_save_failed", error });
      return { ok: false, error: "Email settings could not be saved. Try again." };
    }
    const test = await testEmail(email);
    const data = { login: account.login, address: account.address, senderName: account.senderName, replyTo: account.replyTo, hasPassword: account.hasPassword, healthy: test.healthy };
    revalidatePath("/staff/settings");
    return test.ok ? { ok: true, data } : { ok: true, data, testError: test.error };
  });
}

type TestEmailResult = ActionResult & { healthy: boolean };

async function testEmail(email: string): Promise<TestEmailResult> {
  try {
    await sendTestEmail(email);
    return { ok: true, healthy: await getMailAccountHealth().catch(() => false) };
  } catch (error) {
    if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
    return { ok: false, healthy: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
  }
}

export async function sendStaffTestEmail(): Promise<TestEmailResult> {
  return withStaff(async ({ email }): Promise<TestEmailResult> => {
    try {
      const account = await getMailAccount();
      if (!account?.hasPassword) return { ok: false, healthy: false, error: "Save your Brevo SMTP settings before sending a test email." };
      const result = await testEmail(email);
      revalidatePath("/staff/settings");
      return result;
    } catch (error) {
      // AppErrors are expected refusals; SMTP failures were already reported where they happened.
      if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
      return { ok: false, healthy: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
    }
  });
}
