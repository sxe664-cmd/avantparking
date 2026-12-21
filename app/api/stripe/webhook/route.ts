import { withProperty } from "@/lib/db";
import { reportIncident } from "@/lib/server/incidents";
import { receiveWebhook } from "./handler";
export const runtime = "nodejs";
// shortcut: delete this legacy address after property 1 uses its registered property webhook.
export async function POST(request: Request): Promise<Response> {
  if (!request.headers.get("stripe-signature")) return new Response("Invalid Stripe signature", { status: 400 });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    reportIncident({ kind: "stripe_webhook_failed" });
    return new Response("STRIPE_WEBHOOK_SECRET is required.", { status: 500 });
  }
  return withProperty(1, () => receiveWebhook(request, secret));
}
