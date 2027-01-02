import { refreshStripeReadiness, recordStripeReadinessFailure } from "@/lib/server/stripe-account";
import Stripe from "stripe";
import { getStripe } from "@/lib/server/stripe";
import { transaction } from "@/lib/sqlite";
import { voidOrder } from "@/lib/server/booking";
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
        const [match] = transaction(tx => tx.query("SELECT id FROM properties WHERE CAST(id AS TEXT)=$1 OR slug=$1", [property]));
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
      const orderId = session.metadata?.order_id;
      if (orderId) {
        const [order] = transaction(tx => tx.query("SELECT id FROM orders WHERE id=$1 OR stripe_session_id=$2", [orderId, session.id]));
        if (!order) throw new Error("This property does not recognize the paid checkout.");
        await settleCheckoutSession(session.id);
      }
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      if (session.metadata?.order_id) {
        transaction(tx => {
          for (const order of tx.query<{ id: string }>("SELECT id FROM orders WHERE stripe_session_id=$1", [session.id])) voidOrder(tx, order.id);
        });
        transaction(tx => tx.query("UPDATE main.orders SET stripe_session_closed_at=$1 WHERE property_id=current_property() AND stripe_session_id=$2", [tx.now, session.id]));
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


