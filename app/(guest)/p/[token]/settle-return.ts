import { reportIncident } from "@/lib/server/incidents";
import { settleCheckoutSession } from "@/lib/server/checkout";
import type { GuestPermit } from "@/lib/types";

/**
 * Confirms the payment a guest just came back from, in case Stripe's notice is late or lost.
 * The page and its status checks both use this. Only this permit's unconfirmed checkouts are asked about.
 */
export async function settleReturn(permit: GuestPermit, sessionId: unknown): Promise<"skipped" | "settled" | "failed"> {
  const unconfirmed = typeof sessionId === "string" && permit.orders.some((order) =>
    order.stripeSessionId === sessionId && !order.stripeSessionClosedAt
    && (order.status === "pending" || order.status === "void"));
  if (!unconfirmed) return "skipped";
  try {
    await settleCheckoutSession(sessionId);
    return "settled";
  } catch (error) {
    reportIncident({ kind: "payment_settlement_failed", error });
    return "failed";
  }
}
