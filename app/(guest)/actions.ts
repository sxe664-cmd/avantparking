"use server";

import { rememberPermit } from "./remember-permit";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { guestPermitCookie, readPermitTokens } from "@/components/guest/remembered-permits";
import { revalidatePath } from "next/cache";
import { registrationSchema, extensionSchema } from "@/lib/validation";
import { startCheckout, startExtension, releaseHold, resumeCheckout, getPermitByToken, expectedReservationErrors } from "@/lib/server/checkout";
import { getSettings } from "@/lib/server/settings";
import { withPropertySlug, withPermitToken, propertyBrand } from "@/lib/server/property-scope";
import { quote } from "@/lib/pricing";
import { TERMS_VERSION, needsQuoteConfirmation, type CheckoutResult } from "@/components/guest/quote-confirmation";
import { reportIncident } from "@/lib/server/incidents";
import { AppError } from "@/lib/server/errors";
import type { ActionResult } from "@/lib/types";

function failure(error: unknown): ActionResult {
  const isAppError = error instanceof AppError;
  const code = isAppError ? error.code : "";
  if (!isAppError || !Object.hasOwn(expectedReservationErrors, code)) reportIncident({ kind: "guest_checkout_failed", error });
  return { ok: false, error: isAppError ? expectedReservationErrors[code] ?? "We couldn’t complete that request. Please try again or contact the front desk." : "Parking payments are temporarily unavailable. Please try again or contact the front desk." };
}

export async function registerAction(slug: string, _previous: CheckoutResult, form: FormData): Promise<CheckoutResult> {
  if (form.get("termsVersion") !== TERMS_VERSION) return { ok: false, error: expectedReservationErrors.terms_changed };
  if (form.get("accepted") !== "true") return { ok: false, error: "Please agree to the terms before paying." };
  const parsed = registrationSchema.safeParse({ ...Object.fromEntries(form), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Please check the highlighted fields.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try {
    const outcome = await withPropertySlug(slug, async (): Promise<CheckoutResult | string> => {
      const priced = quote(await getSettings(), parsed.data.mode, parsed.data.quantity, new Date());
      if (needsQuoteConfirmation(String(form.get("endsAt") ?? ""), priced.endsAt) || Number(form.get("amountCents")) !== priced.amountCents) {
        return { ok: false, error: "Your parking quote has changed. Review the updated expiry and total, then confirm to continue.", updatedQuote: priced, mode: parsed.data.mode, quantity: parsed.data.quantity };
      }
      const checkout = await startCheckout(parsed.data, TERMS_VERSION);
      await rememberPermit(checkout.token);
      return checkout.url;
    });
    if (typeof outcome !== "string") return outcome;
    url = outcome;
  } catch (error) {
    // A guest who already paid on this phone and books again gets their permit, not a dead end.
    const token = error instanceof AppError && error.code === "already_has_parking" ? await rememberedActivePermit(slug, parsed.data.plate) : null;
    if (!token) return failure(error);
    url = `/p/${encodeURIComponent(token)}?existing=1`;
  }
  redirect(url);
}

async function rememberedActivePermit(slug: string, plate: string): Promise<string | null> {
  let tokens: string[];
  try { tokens = readPermitTokens((await cookies()).get(guestPermitCookie)?.value); } catch { return null; }
  for (const token of tokens) {
    const match = await withPermitToken(token, async (token) => {
      const permit = await getPermitByToken(token);
      return permit?.status === "active" && permit.plate === plate && Date.parse(permit.endsAt) > Date.now() && (await propertyBrand()).slug === slug;
    }).catch(() => false);
    if (match) return token;
  }
  return null;
}

export async function extendAction(token: string, _previous: CheckoutResult, form: FormData): Promise<CheckoutResult> {
  const parsed = extensionSchema.safeParse({ mode: form.get("mode"), quantity: Number(form.get("quantity")) });
  if (!parsed.success) return { ok: false, error: "Choose a parking mode and duration.", fieldErrors: parsed.error.flatten().fieldErrors };
  let url: string;
  try {
    const outcome = await withPermitToken(token, async (token): Promise<CheckoutResult | string> => {
      const permit = await getPermitByToken(token);
      if (!permit) return { ok: false, error: "This permit could not be found. Please contact the front desk." };
      const priced = quote(await getSettings(), parsed.data.mode, parsed.data.quantity, permit.endsAt);
      if (needsQuoteConfirmation(String(form.get("endsAt") ?? ""), priced.endsAt) || Number(form.get("amountCents")) !== priced.amountCents) {
        return { ok: false, error: "Your extension quote has changed. Review the updated expiry and total, then confirm to continue.", updatedQuote: priced, mode: parsed.data.mode, quantity: parsed.data.quantity };
      }
      const { url: checkoutUrl } = await startExtension(token, parsed.data.quantity, parsed.data.mode);
      await rememberPermit(token);
      return checkoutUrl;
    });
    if (typeof outcome !== "string") return outcome;
    url = outcome;
  } catch (error) { return failure(error); }
  redirect(url);
}

export async function resumeAction(token: string): Promise<ActionResult> {
  let url: string;
  try { ({ url } = await withPermitToken(token, (token) => resumeCheckout(token))); } catch (error) { return failure(error); }
  redirect(url);
}

export async function releaseAction(token: string): Promise<ActionResult> {
  try { await withPermitToken(token, (token) => releaseHold(token)); } catch (error) { return failure(error); }
  revalidatePath(`/p/${token}`);
  redirect(`/p/${encodeURIComponent(token)}`);
}
