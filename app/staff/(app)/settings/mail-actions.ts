"use server";

import { revalidatePath } from "next/cache";
import { requireStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { getMailAccount, saveMailAccount, sendTestEmail } from "@/lib/server/mail-account";
import type { ActionResult, MailAccount } from "@/lib/types";
import { mailAccountSchema } from "@/lib/validation";

export async function saveEmailAccount(form: FormData): Promise<ActionResult<MailAccount>> {
  const { userId } = await requireStaff();
  const parsed = mailAccountSchema.safeParse({
    address: form.get("address"),
    senderName: form.get("senderName"),
    appPassword: form.get("appPassword") || undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: "Check the highlighted fields and try again.", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  try {
    const account = await saveMailAccount(parsed.data, userId);
    revalidatePath("/staff/settings");
    return { ok: true, data: { address: account.address, senderName: account.senderName, hasPassword: account.hasPassword } };
  } catch (error) {
    return { ok: false, error: error instanceof AppError ? error.message : "Email settings could not be saved. Try again." };
  }
}

export async function sendStaffTestEmail(): Promise<ActionResult> {
  const { email } = await requireStaff();
  try {
    const account = await getMailAccount();
    if (!account?.hasPassword) return { ok: false, error: "Save your Gmail account and app password before sending a test email." };
    await sendTestEmail(email);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
  }
}
