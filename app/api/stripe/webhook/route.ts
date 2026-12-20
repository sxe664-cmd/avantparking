import { reportIncident } from "@/lib/server/incidents";
import type Stripe from "stripe";
import { query } from "@/lib/db";
import { settleCheckoutSession } from "@/lib/server/checkout";
import { reconcileStripeRefund } from "@/lib/server/refunds";
import { withStripePayment } from "@/lib/server/property-scope";
import { getStripe } from "@/lib/server/stripe";
export const runtime = "nodejs";
export async function POST(request: Request): Promise<Response> {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Invalid Stripe signature", { status: 400 });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    reportIncident({ kind: "stripe_webhook_failed" });
    return new Response("STRIPE_WEBHOOK_SECRET is required.", { status: 500 });
  }
  try {
    const stripe = getStripe();
    const body = await request.text();
    let event: Stripe.Event;
    try { event = stripe.webhooks.constructEvent(body, signature, secret); }
    catch { return new Response("Invalid Stripe signature", { status: 400 }); }
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const orderId = session.metadata?.order_id;
      if (orderId) {
        const outcome = await withStripePayment({ orderId, sessionId: session.id }, () => settleCheckoutSession(session.id));
        // A paid checkout nobody recognizes must not be acknowledged, so Stripe retries it.
        if (outcome === undefined) throw new Error("No property has this paid checkout.");
      }
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      if (session.metadata?.order_id) {
        await withStripePayment({ sessionId: session.id }, async () => {
          await query("SELECT void_order(id) FROM orders WHERE stripe_session_id=$1", [session.id]);
          await query("UPDATE orders SET stripe_session_closed_at=now() WHERE stripe_session_id=$1", [session.id]);
        });
      }
    } else if (event.type === "refund.created" || event.type === "refund.updated" || event.type === "refund.failed" || event.type === "charge.refund.updated") {
      const refund = event.data.object;
      const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
      await withStripePayment({ paymentIntentId, refundId: refund.id, localRefundId: refund.metadata?.parking_refund_id },
        () => reconcileStripeRefund(refund));
    }
    return new Response(null, { status: 200 });
  } catch (error) {
    reportIncident({ kind: "stripe_webhook_failed", error });
    return new Response("Stripe webhook processing failed", { status: 500 });
  }
}
