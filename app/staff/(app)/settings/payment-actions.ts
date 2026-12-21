"use server";

import { revalidatePath } from "next/cache";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { reportIncident } from "@/lib/server/incidents";
import { saveStripeAccount, type StripeAccountStatus } from "@/lib/server/stripe-account";
import type { ActionResult } from "@/lib/types";

export async function savePaymentAccount(form: FormData): Promise<ActionResult<StripeAccountStatus>> {
  return withStaff(async ({ userId }): Promise<ActionResult<StripeAccountStatus>> => {
    try {
      const value = form.get("secretKey");
      const account = await saveStripeAccount({ secretKey: typeof value === "string" ? value : "" }, userId);
      revalidatePath("/staff/settings");
      return { ok: true, data: account };
    } catch (error) {
      if (error instanceof AppError && error.code === "invalid_input") return { ok: false, error: error.message };
      reportIncident({ kind: "settings_save_failed", error });
      return { ok: false, error: "Payment settings could not be saved. Try again. If this continues, ask your administrator." };
    }
  });
}
