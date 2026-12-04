"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { registrationSchema, extensionSchema } from "@/lib/validation";
import { startCheckout, startExtension, releaseHold, resumeCheckout } from "@/lib/server/checkout";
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

export async function registerAction(_previous: ActionResult, form: FormData): Promise<ActionResult> {
  const parsed = registrationSchema.safeParse({ ...Object.fromEntries(form), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Please check the highlighted fields.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try { ({ url } = await startCheckout(parsed.data)); } catch (error) { return failure(error); }
  redirect(url);
}

export async function extendAction(token: string, _previous: ActionResult, form: FormData): Promise<ActionResult> {
  const parsed = extensionSchema.safeParse({ mode: form.get("mode"), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Choose a parking mode and duration.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try { ({ url } = await startExtension(token, parsed.data.quantity, parsed.data.mode)); } catch (error) { return failure(error); }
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
