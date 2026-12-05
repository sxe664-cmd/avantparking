import type { ActionResult, Quote } from "@/lib/types";

export type CheckoutResult = ActionResult & { updatedQuote?: Quote; mode?: string; quantity?: number };

export function needsQuoteConfirmation(shownEndsAt: string, currentEndsAt: string): boolean {
  const difference = Math.abs(Date.parse(shownEndsAt) - Date.parse(currentEndsAt));
  return !Number.isFinite(difference) || difference > 120_000;
}
