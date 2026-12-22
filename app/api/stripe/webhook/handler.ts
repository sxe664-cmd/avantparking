import { refreshStripeReadiness, recordStripeReadinessFailure } from "@/lib/server/stripe-account";
import Stripe from "stripe";
import { getStripe } from "@/lib/server/stripe";
import { query } from "@/lib/db";
import { settleCheckoutSession } from "@/lib/server/checkout";
import { reconcileStripeRefund } from "@/lib/server/refunds";
import { reportIncident } from "@/lib/server/incidents";

export async function receiveWebhook(request: Request, secret: string): Promise<Response> {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Invalid Stripe signature", { status: 400 });
  try {
    const body = await request.text();
    let event: Stripe.Event;
    try { event = new Stripe("sk_test_signature_verification").webhooks.constructEvent(body, signature, secret); }
    catch { return new Response("Invalid Stripe signature", { status: 400 }); }
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.expired") {
      const property = event.data.object.metadata?.property;
      if (property) {
        const [match] = await query("SELECT id FROM properties WHERE id=current_property_id() AND (id::text=$1 OR slug=$1)", [property]);
        if (!match) return new Response(null, { status: 200 });
      }
    }
    if (event.type === "account.updated") {
      const checkedAt = new Date();
      try {
        await refreshStripeReadiness(await (await getStripe()).accounts.retrieve(null), checkedAt);
      } catch (error) {
        await recordStripeReadinessFailure(checkedAt);
        throw error;
      }
    } else if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      if (session.metadata?.order_id) {
        const [order] = await query("SELECT id FROM orders WHERE id::text=$1 OR stripe_session_id=$2", [session.metadata.order_id, session.id]);
        if (!order) throw new Error("This property does not recognize the paid checkout.");
        await settleCheckoutSession(session.id);
      }
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      if (session.metadata?.order_id) {
        await query("SELECT void_order(id) FROM orders WHERE stripe_session_id=$1", [session.id]);
        await query("UPDATE orders SET stripe_session_closed_at=now() WHERE stripe_session_id=$1", [session.id]);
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


