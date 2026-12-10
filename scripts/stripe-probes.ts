import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';

export const stripeShapeDirectory = new URL('../tests/contracts/stripe/', import.meta.url);
export const recordStripeShapesCommand =
  'node --require ./scripts/local-runtime.cjs --import tsx scripts/record-provider-shapes.ts --stripe';

const stripeEventTypes = [
  'checkout.session.completed', 'checkout.session.expired', 'refund.created',
  'refund.updated', 'refund.failed', 'charge.refund.updated',
] as const;

function checkoutProbeParams(orderId: string): Stripe.Checkout.SessionCreateParams {
  const returnUrl = 'https://example.com/p/shape-recorder';
  return {
    mode: 'payment',
    allowed_payment_method_types: ['card'],
    wallet_options: { link: { display: 'never' } },
    adaptive_pricing: { enabled: false },
    customer_email: 'shape-recorder@example.com',
    client_reference_id: orderId,
    metadata: { order_id: orderId },
    expires_at: Math.floor(Date.now() / 1_000) + 31 * 60,
    success_url: returnUrl + '?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: returnUrl + '?checkout=cancelled',
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: 500,
        product_data: { name: 'Shape recorder parking', description: 'Valid until 12:00 PM' },
      },
    }],
  };
}

export function stripeProbeClient(key: string, origin = 'https://api.stripe.com') {
  const url = new URL(origin);
  const stripe = new Stripe(key, {
    host: url.hostname,
    port: url.port,
    protocol: url.protocol === 'http:' ? 'http' : 'https',
    maxNetworkRetries: 0,
    timeout: 10_000,
    httpClient: Stripe.createFetchHttpClient(),
  });
  const sessions = stripe.checkout.sessions;

  return {
    stripe,
    createCheckout() {
      const orderId = randomUUID();
      return sessions.create(checkoutProbeParams(orderId), { idempotencyKey: 'checkout:' + orderId });
    },
    async expireError(id: string): Promise<unknown> {
      // Use the HTTP body because the SDK turns Stripe errors into enriched Error objects.
      const response = await fetch(new URL('/v1/checkout/sessions/' + encodeURIComponent(id) + '/expire', origin), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': Stripe.API_VERSION },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 400) {
        await response.body?.cancel();
        throw new Error(`Expected HTTP 400 for expiring a closed Checkout Session, received ${response.status}.`);
      }
      return response.json();
    },
  };
}

export function recentRefundParams(): Stripe.RefundListParams {
  return { created: { gte: Math.floor(Date.now() / 1_000) - 40 * 24 * 3_600 }, limit: 100 };
}

export function refundsForPayment(paymentIntent: string): Stripe.RefundListParams {
  return { payment_intent: paymentIntent, limit: 100 };
}

// The shape utility samples the first array element. Keep the list envelope and
// give each refund its own sample so every selected item contributes its types.
export function refundListSamples(page: Stripe.ApiList<Stripe.Refund>) {
  return page.data.slice(0, 5).map(refund => ({ ...page, data: [refund] }));
}

export async function recordStripeSamples(
  key: string,
  save: (endpoint: string, samples: unknown[]) => Promise<void>,
) {
  const { stripe, createCheckout, expireError } = stripeProbeClient(key);
  const sessions = stripe.checkout.sessions;

  async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      // Stripe errors can include object IDs and request details.
      throw new Error(`${label} failed. Check the test key permissions and Stripe Dashboard logs.`);
    }
  }

  const fresh = await step('Checkout Session create', createCheckout);
  let open: Stripe.Checkout.Session;
  let expired: Stripe.Checkout.Session;
  try {
    open = await step('Checkout Session retrieve', () => sessions.retrieve(fresh.id));
  } finally {
    expired = await step('Checkout Session expire', () => sessions.expire(fresh.id));
  }
  const expiredRead = await step('Expired Checkout Session retrieve', () => sessions.retrieve(fresh.id));
  await save('checkout-session-create', [fresh]);
  await save('checkout-session-retrieve', [open, expiredRead]);
  await save('checkout-session-expire', [expired]);
  await save('checkout-session-expire-error', [await step('Repeat Checkout Session expire', () => expireError(fresh.id))]);

  const completePaid = await step('Complete Checkout Sessions list', async () => {
    const matches: Stripe.Checkout.Session[] = [];
    for await (const session of sessions.list({ status: 'complete', limit: 100 })) {
      if (session.payment_status !== 'paid') continue;
      matches.push(session);
      if (matches.length === 5) break;
    }
    return matches;
  });
  const paid = [];
  for (const session of completePaid) {
    paid.push(await step('Paid Checkout Session retrieve', () => sessions.retrieve(session.id)));
  }
  await save('checkout-session-retrieve-paid', paid);

  const recent = await step('Recent refunds list', () => stripe.refunds.list(recentRefundParams()));
  const existing = await step('Existing refunds list', () => stripe.refunds.list({ limit: 5 }));
  const refunds = [];
  for (const refund of existing.data) {
    refunds.push(await step('Refund retrieve', () => stripe.refunds.retrieve(refund.id)));
  }
  // Refund creation is intentionally sampled using existing Refund objects.
  await save('refund-create', refunds);
  await save('refund-retrieve', refunds);
  await save('refund-list-created', refundListSamples(recent));
  const appRefund = existing.data.find(refund =>
    typeof refund.payment_intent === 'string' && refund.metadata?.parking_refund_id);
  const paymentIntent = (appRefund ?? existing.data.find(refund => typeof refund.payment_intent === 'string'))?.payment_intent;
  const byPayment = typeof paymentIntent === 'string'
    ? await step('Refunds by payment intent list', () => stripe.refunds.list(refundsForPayment(paymentIntent)))
    : undefined;
  await save('refund-list-payment-intent', byPayment ? refundListSamples(byPayment) : []);

  for (const type of stripeEventTypes) {
    const events = await step(`${type} events list`, () => stripe.events.list({ type, limit: 5 }));
    await save(type, events.data);
  }
}
