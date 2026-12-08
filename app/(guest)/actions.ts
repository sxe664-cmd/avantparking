"use server";

import { rememberPermit } from "./remember-permit";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { registrationSchema, extensionSchema } from "@/lib/validation";
import { startCheckout, startExtension, releaseHold, resumeCheckout, getPermitByToken } from "@/lib/server/checkout";
import { getSettings } from "@/lib/server/settings";
import { quote } from "@/lib/pricing";
import { needsQuoteConfirmation, type CheckoutResult } from "@/components/guest/quote-confirmation";
import { AppError } from "@/lib/server/errors";
import type { ActionResult } from "@/lib/types";

function failure(error: unknown): ActionResult {
  const messages: Record<string, string> = {
    capacity_full: "Parking is currently full. Please contact the front desk or try again later.",
    not_extendable: "This permit can no longer be extended. Refresh this page or register again.",
    stale_quote: "Your permit has changed. Refresh this page to see the latest end time before paying.",
  };
  return { ok: false, error: error instanceof AppError ? messages[error.code] ?? "We couldn’t complete that request. Please try again or contact the front desk." : "Parking payments are temporarily unavailable. Please try again or contact the front desk." };
}

export async function registerAction(_previous: CheckoutResult, form: FormData): Promise<CheckoutResult> {
  const parsed = registrationSchema.safeParse({ ...Object.fromEntries(form), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Please check the highlighted fields.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try {
    const priced = quote(await getSettings(), parsed.data.mode, parsed.data.quantity, new Date());
    if (needsQuoteConfirmation(String(form.get("endsAt") ?? ""), priced.endsAt) || Number(form.get("amountCents")) !== priced.amountCents) {
      return { ok: false, error: "Your parking quote has changed. Review the updated expiry and total, then confirm to continue.", updatedQuote: priced, mode: parsed.data.mode, quantity: parsed.data.quantity };
    }
    const checkout = await startCheckout(parsed.data);
    url = checkout.url;
    await rememberPermit(checkout.token);
  } catch (error) { return failure(error); }
  redirect(url);
}

export async function extendAction(token: string, _previous: CheckoutResult, form: FormData): Promise<CheckoutResult> {
  const parsed = extensionSchema.safeParse({ mode: form.get("mode"), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Choose a parking mode and duration.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try {
    const permit = await getPermitByToken(token);
    if (!permit) return { ok: false, error: "This permit could not be found. Please contact the front desk." };
    const priced = quote(await getSettings(), parsed.data.mode, parsed.data.quantity, permit.endsAt);
    if (needsQuoteConfirmation(String(form.get("endsAt") ?? ""), priced.endsAt) || Number(form.get("amountCents")) !== priced.amountCents) {
      return { ok: false, error: "Your extension quote has changed. Review the updated expiry and total, then confirm to continue.", updatedQuote: priced, mode: parsed.data.mode, quantity: parsed.data.quantity };
    }
    ({ url } = await startExtension(token, parsed.data.quantity, parsed.data.mode));
    await rememberPermit(token);
  } catch (error) { return failure(error); }
  redirect(url);
}

export async function resumeAction(token: string): Promise<ActionResult> {
  let url: string;
  try { ({ url } = await resumeCheckout(token)); } catch (error) { return failure(error); }
  redirect(url);
}

export async function releaseAction(token: string): Promise<ActionResult> {
  try { await releaseHold(token); } catch (error) { return failure(error); }
  revalidatePath(`/p/${token}`);
  redirect(`/p/${encodeURIComponent(token)}`);
}
