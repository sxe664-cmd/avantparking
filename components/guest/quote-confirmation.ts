import type { ActionResult, Quote } from "@/lib/types";

export type CheckoutResult = ActionResult & { updatedQuote?: Quote; mode?: string; quantity?: number };

export function needsQuoteConfirmation(shownEndsAt: string, currentEndsAt: string): boolean {
  const difference = Math.abs(Date.parse(shownEndsAt) - Date.parse(currentEndsAt));
  return !Number.isFinite(difference) || difference > 120_000;
}

// Bump this version whenever any shared terms text changes.
export const TERMS_VERSION = "2026-12-21";
export const TERMS_TEMPLATE = [
  { title: "Parking is at your own risk", text: "To the fullest extent permitted by law, {operator} is not responsible or liable for damage to, theft of, or loss from your vehicle or its contents, or for personal injury. {operator} provides no bailment or security. Your vehicle remains in your care. By choosing to park, you accept these terms." },
  { title: "Your parking permit", text: "Your permit covers only the registered vehicle for the time you paid for. Vehicles without a valid permit or vehicles that stay past the permit's end time may be subject to action as permitted by law." },
  { title: "Parking records", text: "We keep license plates for 13 months for parking records." },
  { title: "Questions", text: "For questions about these terms, contact the front desk." },
] as const;
