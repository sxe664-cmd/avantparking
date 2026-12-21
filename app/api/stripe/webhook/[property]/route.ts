import { withPropertySlug } from "@/lib/server/property-scope";
import { readStripeWebhookSecret } from "@/lib/server/stripe-account";
import { AppError } from "@/lib/server/errors";
import { reportIncident } from "@/lib/server/incidents";
import { receiveWebhook } from "../handler";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ property: string }> }): Promise<Response> {
  try {
    const { property } = await context.params;
    return await withPropertySlug(property, async () => {
      const secret = await readStripeWebhookSecret();
      if (!secret) return new Response("Webhook is not configured", { status: 400 });
      return receiveWebhook(request, secret);
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "property_not_found") return new Response("Property not found", { status: 404 });
    reportIncident({ kind: "stripe_webhook_failed", error });
    return new Response("Stripe webhook processing failed", { status: 500 });
  }
}
