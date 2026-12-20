import { reportIncident } from "@/lib/server/incidents";
import type Stripe from "stripe";
import { query } from "@/lib/db";
import { settleCheckoutSession } from "@/lib/server/checkout";
import { reconcileStripeRefund } from "@/lib/server/refunds";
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
      if (event.data.object.metadata?.order_id) await settleCheckoutSession(event.data.object.id);
    } else if (event.type === "checkout.session.expired") {
      if (event.data.object.metadata?.order_id) {
        await query("SELECT void_order(id) FROM orders WHERE stripe_session_id=$1", [event.data.object.id]);
        await query("UPDATE orders SET stripe_session_closed_at=now() WHERE stripe_session_id=$1", [event.data.object.id]);
      }
    } else if (event.type === "refund.created" || event.type === "refund.updated" || event.type === "refund.failed" || event.type === "charge.refund.updated") {
      await reconcileStripeRefund(event.data.object);
    }
    return new Response(null, { status: 200 });
  } catch (error) {
    reportIncident({ kind: "stripe_webhook_failed", error });
    return new Response("Stripe webhook processing failed", { status: 500 });
  }
}
