"use server";

import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { sendAccountEmail } from "@/lib/server/mail-account";
import { reportIncident } from "@/lib/server/incidents";
import type { ActionResult, MailAccount } from "@/lib/types";

type SaveEmailResult = Extract<ActionResult, { ok: false }> | {
  ok: true; data: MailAccount & { replyTo: string; healthy: boolean }; testError?: string;
};

export async function saveEmailAccount(form: FormData): Promise<SaveEmailResult> {
  void form;
  return withStaff(async () => ({ ok: false, error: "The sending account is managed by your administrator." }));
}

export async function sendStaffTestEmail(): Promise<ActionResult & { healthy: boolean }> {
  return withStaff(async ({ email }) => {
    try {
      await sendAccountEmail({ to: email, subject: "Avant Parking test email",
        text: "The Avant Parking sending account is working." }, true);
      return { ok: true, healthy: true };
    } catch (error) {
      if (!(error instanceof AppError)) reportIncident({ kind: "mail_delivery_failed", error });
      return { ok: false, healthy: false, error: error instanceof AppError ? error.message : "The test email could not be sent. Try again." };
    }
  });
}
