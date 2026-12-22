import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import Stripe from 'stripe';
import { createFakeStripeServer } from '../../scripts/local-stack';
import { fakeStripe } from './local-stack';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
const received: string[] = [];
const webhook = createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  received.push(req.url!);
  res.writeHead(200).end();
});
const destination = await listen(webhook);
const server = createFakeStripeServer(`${destination}/legacy`, 'whsec_check');
const origin = await listen(server);
const options = { host: '127.0.0.1', port: Number(new URL(origin).port), protocol: 'http' as const, maxNetworkRetries: 0 };
const first = new Stripe(fakeStripe.keys[1], options);
const second = new Stripe(fakeStripe.keys[2], options);
try {
  assert.equal((await first.accounts.retrieve(null)).id, 'acct_1');
  assert.equal((await second.accounts.retrieve(null)).charges_enabled, true);
  const restricted = await new Stripe(fakeStripe.restrictedKey, options).accounts.retrieve(null);
  assert.equal(restricted.charges_enabled, false);
  assert.equal(restricted.requirements?.disabled_reason, 'requirements.past_due');
  await assert.rejects(new Stripe('sk_test_wrong_key', options).accounts.retrieve(null), Stripe.errors.StripeAuthenticationError);
  const missing = await fetch(`${origin}/v1/webhook_endpoints`, { method: 'POST', headers: { authorization: `Bearer ${fakeStripe.keys[2]}` }, body: new URLSearchParams({ url: destination }) });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.param, 'enabled_events');
  const removed = await second.webhookEndpoints.create({ url: `${destination}/removed`, enabled_events: ['checkout.session.completed'] });
  const kept = await second.webhookEndpoints.create({ url: `${destination}/old`, enabled_events: ['checkout.session.completed'] });
  const other = await second.webhookEndpoints.create({ url: `${destination}/other-event`, enabled_events: ['refund.created'] });
  const additional = await second.webhookEndpoints.create({ url: `${destination}/additional`, enabled_events: ['*'] });
  await first.webhookEndpoints.create({ url: `${destination}/wrong-account`, enabled_events: ['checkout.session.completed'] });
  await assert.rejects(first.webhookEndpoints.del(kept.id), Stripe.errors.StripeInvalidRequestError);
  await second.webhookEndpoints.del(removed.id);
  await second.webhookEndpoints.update(kept.id, { url: `${destination}/updated` });
  assert.equal((await second.webhookEndpoints.retrieve(kept.id)).url, `${destination}/updated`);
  assert.equal((await second.webhookEndpoints.retrieve(other.id)).url, `${destination}/other-event`);
  assert.equal((await second.webhookEndpoints.retrieve(additional.id)).url, `${destination}/additional`);
  const session = await second.checkout.sessions.create({ mode: 'payment', success_url: `${destination}/success`, cancel_url: `${destination}/cancel`, line_items: [{ price_data: { currency: 'usd', unit_amount: 1234, product_data: { name: 'Parking' } }, quantity: 1 }] });
  await assert.rejects(first.checkout.sessions.retrieve(session.id), Stripe.errors.StripeInvalidRequestError);
  const paid = await fetch(session.url!, { method: 'POST', body: new URLSearchParams({ action: 'pay' }), redirect: 'manual' });
  assert.equal(paid.status, 303);
  assert.deepEqual(received, ['/updated', '/additional']);
  const settled = await second.checkout.sessions.retrieve(session.id);
  assert.equal(settled.payment_status, 'paid');
  const refund = await second.refunds.create({ payment_intent: String(settled.payment_intent), amount: 100 });
  await assert.rejects(first.refunds.retrieve(refund.id), Stripe.errors.StripeInvalidRequestError);
  assert.equal((await second.refunds.retrieve(refund.id)).id, refund.id);
  const deliveries = await (await fetch(`${origin}/__test/webhook-deliveries`)).json();
  assert.deepEqual(deliveries.map((entry: { url: string }) => entry.url), [`${destination}/updated`, `${destination}/additional`]);
  console.log('PASS: Stripe SDK account validation, restricted account, missing subscriptions, multiple endpoints, scoped delete/update, event delivery and account isolation.');
} finally {
  await close(server);
  await close(webhook);
}
