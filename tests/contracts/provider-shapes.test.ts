import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeAuthServer, createFakeStripeServer } from '../../scripts/local-stack';
import { responseShape } from '../../scripts/provider-shape';
import { authShapeDirectory, createAuthProbes, recordAuthShapesCommand } from '../../scripts/supabase-auth-probes';

import {
  recentRefundParams, recordStripeShapesCommand, refundListSamples, refundsForPayment,
  stripeProbeClient, stripeShapeDirectory,
} from '../../scripts/stripe-probes';

async function listen(server: Server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake provider did not bind a TCP port.');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

const requiredSessionPaths = ['access_token', 'refresh_token', 'expires_in', 'user.id'];
const requiredErrorPaths = ['code', 'message'];
const requiredPaths = {
  'admin-users': ['id', 'email'],
  'admin-generate-link': ['hashed_token'],
  'token-password': requiredSessionPaths,
  'token-refresh': requiredSessionPaths,
  'verify-recovery': requiredSessionPaths,
  'verify-recovery-expired': requiredErrorPaths,
  'user-get': ['id'],
  'user-put': [],
  'user-put-same-password': requiredErrorPaths,
  'user-put-weak-password': [...requiredErrorPaths, 'weak_password.reasons[]'],
  'logout': [],
  'settings': [],
  'jwks': ['keys'],
} satisfies Record<keyof ReturnType<typeof createAuthProbes>['responses'], string[]>;

function parseShape(lines: string[]) {
  return new Map(lines.filter(line => line && !line.startsWith('#')).map(line => {
    const separator = line.lastIndexOf(': ');
    if (separator < 1) throw new Error('Expected a path: type line in the response shape.');
    return [line.slice(0, separator), line.slice(separator + 2)];
  }));
}

async function expectRecordedShape(
  provider: string,
  endpoint: string,
  directory: URL,
  command: string,
  paths: string[],
  probe: () => Promise<unknown[]>,
) {
  const file = `${endpoint}.shape.txt`;
  const fixture = await readFile(new URL(file, directory), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`${provider} ${endpoint}: missing ${directory.pathname.split('/').slice(-4, -1).join('/')}/${file}. Record it with:\n${command}`);
  });
  const real = parseShape(fixture.trim().split(/\r?\n/));
  const instruction = `${provider} ${endpoint}: update the fake in scripts/local-stack.ts to match the real response recorded by scripts/record-provider-shapes.ts`;
  const samples = await probe().catch((error: Error) => {
    throw new Error(`${instruction}\n${error.message}`);
  });
  const fake = parseShape(responseShape(...samples));
  const sampleShapes = samples.map(sample => parseShape(responseShape(sample)));
  const differences: string[] = [];

  for (const path of ['$', ...paths]) {
    if (!real.has(path)) differences.push(`Real fixture is missing required path ${path}. Re-record it with: ${command}`);
    if (sampleShapes.length === 0 || sampleShapes.some(shape => !shape.has(path))) {
      differences.push(`Missing from fake: ${path}: ${real.get(path) ?? '(required)'}`);
    }
  }
  for (const [path, actual] of fake) {
    const expected = real.get(path);
    const allowed = expected?.split('|') ?? [];
    if (actual.split('|').some(type => !allowed.includes(type))) {
      differences.push(`Fake: ${path}: ${actual}. Real: ${expected === undefined ? '(absent)' : `${path}: ${expected}`}`);
    }
  }

  expect(differences, `${instruction}\n${differences.join('\n')}`).toEqual([]);
}

describe('Supabase Auth shapes', () => {
  const server = createFakeAuthServer();
  let probes: ReturnType<typeof createAuthProbes>;

  beforeAll(async () => {
    probes = createAuthProbes(await listen(server), 'fake-public-key', 'fake-admin-key');
  });

  afterAll(async () => {
    try {
      await probes?.removeUser();
    } finally {
      await close(server);
    }
  });

  for (const endpoint of Object.keys(requiredPaths) as (keyof typeof requiredPaths)[]) {
    it(`matches the recorded Supabase Auth shape for ${endpoint}`, () =>
      expectRecordedShape('Supabase Auth', endpoint, authShapeDirectory, recordAuthShapesCommand,
        requiredPaths[endpoint], async () => [await probes.responses[endpoint]()]));
  }
});

describe('Stripe shapes', () => {
  const webhookSecret = 'whsec_test_provider_shape';
  const events = new Map<string, Stripe.Event>();
  const webhook = createServer(async (req, res) => {
    try {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      const event = Stripe.webhooks.constructEvent(payload, String(req.headers['stripe-signature']), webhookSecret);
      if (event.type === 'checkout.session.completed') events.set(event.data.object.id, event);
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  let server: Server;
  let probes: ReturnType<typeof stripeProbeClient>;

  beforeAll(async () => {
    server = createFakeStripeServer(await listen(webhook) + '/api/stripe/webhook', webhookSecret);
    probes = stripeProbeClient('sk_test_provider_shape', await listen(server));
  });

  afterAll(async () => {
    await Promise.all([server && close(server), close(webhook)]);
  });

  async function payCheckout() {
    const session = await probes.createCheckout();
    if (!session.url) throw new Error('Fake Stripe did not return a hosted Checkout URL.');
    const response = await fetch(session.url, {
      method: 'POST', body: new URLSearchParams({ action: 'pay' }), redirect: 'manual',
    });
    await response.body?.cancel();
    expect(response.status).toBe(303);
    return session.id;
  }

  const sessionPaths = ['id', 'status', 'payment_status', 'payment_intent', 'amount_total', 'metadata.order_id', 'url', 'expires_at'];
  const refundPaths = ['id', 'status', 'amount', 'payment_intent', 'metadata.parking_refund_id', 'created'];
  const refundListPaths = ['object', 'has_more', 'url', 'data', ...refundPaths.map(path => `data[].${path}`)];

  async function createRefund() {
    const session = await probes.stripe.checkout.sessions.retrieve(await payCheckout());
    if (typeof session.payment_intent !== 'string') throw new Error('Fake Checkout did not assign a payment intent ID.');
    const refund = await probes.stripe.refunds.create({
      payment_intent: session.payment_intent, amount: 500, metadata: { parking_refund_id: 'shape-refund' },
    }, { idempotencyKey: 'auto-refund:' + session.id });
    return { refund, paymentIntent: session.payment_intent };
  }

  const cases: Record<string, [string[], () => Promise<unknown[]>]> = {
    'checkout-session-create': [sessionPaths, async () => [await probes.createCheckout()]],
    'checkout-session-retrieve': [sessionPaths, async () => {
      const { id } = await probes.createCheckout();
      const sessions = probes.stripe.checkout.sessions;
      const open = await sessions.retrieve(id);
      await sessions.expire(id);
      return [open, await sessions.retrieve(id)];
    }],
    'checkout-session-retrieve-paid': [sessionPaths, async () =>
      [await probes.stripe.checkout.sessions.retrieve(await payCheckout())]],
    'checkout-session-expire': [sessionPaths, async () =>
      [await probes.stripe.checkout.sessions.expire((await probes.createCheckout()).id)]],
    'checkout-session-expire-error': [['error.type', 'error.message'], async () => {
      const { id } = await probes.createCheckout();
      await probes.stripe.checkout.sessions.expire(id);
      return [await probes.expireError(id), await probes.expireError(await payCheckout())];
    }],
    'refund-create': [refundPaths, async () => [(await createRefund()).refund]],
    'refund-retrieve': [refundPaths, async () =>
      [await probes.stripe.refunds.retrieve((await createRefund()).refund.id)]],
    'refund-list-created': [refundListPaths, async () => {
      await createRefund();
      return refundListSamples(await probes.stripe.refunds.list(recentRefundParams()));
    }],
    'refund-list-payment-intent': [refundListPaths, async () => {
      const { paymentIntent } = await createRefund();
      return refundListSamples(await probes.stripe.refunds.list(refundsForPayment(paymentIntent)));
    }],
    'checkout.session.completed': [['id', 'object', 'type', 'data.object.id', 'data.object.metadata.order_id'], async () =>
      [events.get(await payCheckout())]],
  };

  for (const [endpoint, [paths, probe]] of Object.entries(cases)) {
    it(`matches the recorded Stripe shape for ${endpoint}`, () =>
      expectRecordedShape('Stripe', endpoint, stripeShapeDirectory, recordStripeShapesCommand, paths, probe));
  }
});

it('lists types, nullable alternatives and only the first array element', () => {
  expect(responseShape(
    { identities: [{ id: 'discarded' }, { ignored: 123 }], confirmed_at: null },
    { identities: [], confirmed_at: 'discarded' },
  )).toEqual(['$: object', 'confirmed_at: string|null', 'identities: array', 'identities[].id: string', 'identities[]: object']);
});
