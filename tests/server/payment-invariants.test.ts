import { saveStripeAccount } from "../../lib/server/stripe-account";
import { once } from 'node:events';
import { createServer } from 'node:http';
import Stripe from 'stripe';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { POST as cron } from '@/app/api/cron/route';
import { POST as webhook } from '@/app/api/stripe/webhook/route';
import { startCheckout, startExtension, resumeCheckout, releaseHold, settleCheckoutSession } from '@/lib/server/checkout';
import { cancelPermit, refundOrder } from '@/lib/server/staff';
import { startDatabase } from '../sqlite/harness';
import { openSql } from '../sqlite/sql';
import { flushIncidents } from '@/lib/server/incidents';
import { useTestProperty } from '@/lib/db';
import { TERMS_VERSION } from "@/components/guest/quote-confirmation";

// Independent provider ledger: failed responses do not roll back accepted money movements.
type Session = { id: string; url: string; status: string; payment_status: string; payment_intent: string;
  amount_total: number; metadata: { order_id: string }; token: string; expires_at: number };
type Refund = { id: string; amount: number; payment_intent: string; status: string; metadata: Record<string, string> };
type Fault = 'none' | 'before' | 'after';
type Action = { kind: string; target: number; fault: Fault; caps?: boolean };
const sessions: Session[] = [];
const refunds: Refund[] = [];
const keys = new Map<string, Session | Refund>();
const reachable = new Set<string>();
const events: { object: object; type: string }[] = [];
const queue = (object: object, type: string) => events.push({ object: structuredClone(object), type });
let fault: Fault = 'none';
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
const staff = '00000000-0000-4000-8000-000000000091';
const secret = 'whsec_invariant_judge';
const signer = new Stripe('sk_test_invariant_judge');
let serverErrors: ReturnType<typeof vi.spyOn>;
const fake = createServer(async (request, response) => {
  const send = (status: number, value: object) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  const fail = () => send(503, { error: { type: 'api_error', message: 'Injected transport failure' } });
  let body = '';
  for await (const chunk of request) body += chunk.toString();
  const form = new URLSearchParams(body);
  if (request.url === "/v1/account") return send(200, { id: "acct_invariants", charges_enabled: true });
  if (request.url === "/v1/webhook_endpoints" && request.method === "POST") return send(200, { id: "we_invariants", secret: "whsec_invariants" });
  if (request.url?.startsWith("/v1/webhook_endpoints/") && request.method === "GET") return send(200, { id: "we_invariants", url: "https://parking.example/api/stripe/webhook/sense28", enabled_events: ["account.updated"] });
  const url = new URL(request.url!, 'http://localhost');
  const write = request.method === 'POST';
  if (fault === 'before') return fail();
  const finish = (value: object) => write && fault === 'after' ? fail() : send(200, value);
  const key = String(request.headers['idempotency-key'] ?? '');
  if (write && key && keys.has(key)) return finish(keys.get(key)!);
  if (url.pathname === '/v1/checkout/sessions' && write) {
    const id = `cs_judge_${sessions.length}`;
    const session: Session = { id, url: `https://checkout.example/${id}`, status: 'open', payment_status: 'unpaid',
      payment_intent: `pi_${id}`, amount_total: Number(form.get('line_items[0][price_data][unit_amount]')),
      metadata: { order_id: form.get('metadata[order_id]')! },
      token: new URL(form.get('cancel_url')!).pathname.split('/').at(-1)!, expires_at: Number(form.get('expires_at')) };
    sessions.push(session);
    if (key) keys.set(key, session);
    return finish(session);
  }
  const match = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(url.pathname);
  if (match) {
    const session = sessions.find(s => s.id === match[1]);
    if (!session) return send(404, { error: { type: 'invalid_request_error', message: 'Missing session' } });
    if (match[2]) {
      if (session.status !== 'open') return send(400, { error: { type: 'invalid_request_error', message: 'Session is not open' } });
      session.status = 'expired';
    }
    return finish(session);
  }
  if (url.pathname === '/v1/refunds' && write) {
    const pi = form.get('payment_intent')!;
    const amount = Number(form.get('amount'));
    const payment = sessions.find(s => s.payment_intent === pi && s.payment_status === 'paid');
    const used = refunds.filter(r => r.payment_intent === pi && r.status !== 'failed').reduce((n, r) => n + r.amount, 0);
    if (!payment || amount <= 0 || used + amount > payment.amount_total) return send(400, { error: { type: 'invalid_request_error', message: 'Refund exceeds payment' } });
    const refund: Refund = { id: `re_judge_${refunds.length}`, payment_intent: pi, amount, status: 'succeeded',
      metadata: form.has('metadata[parking_refund_id]') ? { parking_refund_id: form.get('metadata[parking_refund_id]')! } : {} };
    refunds.push(refund);
    queue(refund, 'refund.created');
    if (key) keys.set(key, refund);
    return finish(refund);
  }
  if (url.pathname === '/v1/refunds' && !write) return send(200, { object: 'list', has_more: false,
    data: refunds.filter(r => !url.searchParams.has('payment_intent') || r.payment_intent === url.searchParams.get('payment_intent')), url: url.pathname });
  if (url.pathname.startsWith('/v1/refunds/')) {
    const refund = refunds.find(r => r.id === url.pathname.split('/').at(-1));
    if (refund) return send(200, refund);
  }
  send(404, { error: { type: 'invalid_request_error', message: `Unsupported fake endpoint ${url.pathname}` } });
});

beforeAll(async () => {
  serverErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const address = fake.address();
  if (!address || typeof address === 'string') throw new Error('No fake Stripe TCP port');
  for (const [name, value] of Object.entries({
    NEXT_PUBLIC_SITE_URL: 'https://parking.example', PERMIT_LINK_SECRET: 'invariant-permit-secret',
    STRIPE_SECRET_KEY: 'sk_test_invariant_judge', STRIPE_WEBHOOK_SECRET: secret,
    CRON_SECRET: 'invariant-cron-secret', STRIPE_API_BASE: `http://127.0.0.1:${address.port}`,
  })) vi.stubEnv(name, value);
  useTestProperty(1);
  vi.stubEnv('MAIL_SECRET_KEY', 'invariant encryption secret for payments');
});

beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
});

afterEach(async () => {
  await flushIncidents();
  sql.close();
  db.stop();
});

afterAll(async () => {
  if (fake.listening) await new Promise<void>(resolve => fake.close(() => resolve()));
  vi.unstubAllEnvs();
  serverErrors.mockRestore();
});

async function reset(capacity: number) {
  fault = 'none'; sessions.length = 0; refunds.length = 0; keys.clear(); reachable.clear(); events.length = 0;
  await saveStripeAccount({secretKey: 'sk_test_invariant_judge'}, staff);
  sql.query('INSERT INTO main.staff(user_id,email,property_id) VALUES($1,$2,1)', [staff, 'judge@example.com']);
  sql.query('UPDATE main.settings SET capacity=$1,hourly_rate_cents=300,notify_expiring=0,notify_expired=0 WHERE property_id=1', [capacity]);
}

async function deliver(object: object, type: string) {
  // Serialize now: delayed events carry snapshots, never references to mutable provider state.
  const payload = JSON.stringify({ id: `evt_judge_${type}`, type, data: { object } });
  return webhook(new Request('http://localhost/api/stripe/webhook', { method: 'POST', body: payload,
    headers: { 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload, secret }) } }));
}

async function tick() {
  return cron(new Request('http://localhost/api/cron', { method: 'POST', headers: { authorization: 'Bearer invariant-cron-secret' } }));
}

async function quiet() {
  fault = 'none';
  let lastError = '';
  // Advance recovery eligibility without moving purchased coverage or replaying lost webhooks.
  for (let round = 0; round < 4; round++) {
    for (const table of ['orders', 'refunds']) {
      sql.query(`UPDATE main.${table} SET
        created_at=strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'-10 minutes'),
        last_stripe_check_at=strftime('%Y-%m-%dT%H:%M:%fZ',last_stripe_check_at,'-10 minutes')
        WHERE property_id=1`);
    }
    const result = await tick();
    lastError = result.status !== 200 ? `RECOVERY fault-free cron returned ${result.status}: ${await result.text()}` : '';
  }
  return lastError ? [lastError] : [];
}

async function act(a: Action) {
  fault = a.fault;
  const s = sessions.length ? sessions[a.target % sessions.length] : undefined;
  const registration = { plate: `CAR${a.target % 3}`, make: 'Toyota',
    email: a.caps ? `GUEST${a.target % 3}@EXAMPLE.COM` : `guest${a.target % 3}@example.com`, mode: 'hourly' as const, quantity: 60 };
  switch (a.kind) {
    case 'book': reachable.add((await startCheckout(registration, TERMS_VERSION)).url); break;
    case 'double': {
      const results = await Promise.allSettled([startCheckout(registration, TERMS_VERSION), startCheckout(registration, TERMS_VERSION)]);
      for (const result of results) if (result.status === 'fulfilled') reachable.add(result.value.url);
      break;
    }
    case 'pay': if (s?.status === 'open' && reachable.has(s.url)) { s.status = 'complete'; s.payment_status = 'paid'; queue(s, 'checkout.session.completed'); } break;
    case 'return': if (s) await settleCheckoutSession(s.id); break;
    case 'resume': if (s && reachable.has(s.url)) reachable.add((await resumeCheckout(s.token)).url); break;
    case 'release': if (s) await releaseHold(s.token); break;
    case 'extend': if (s && reachable.has(s.url)) reachable.add((await startExtension(s.token, 60, 'hourly')).url); break;
    case 'cancel': if (s) await cancelPermit(s.token.split('.')[0], 'Guest left', staff); break;
    case 'refund': if (s?.payment_status === 'paid') await refundOrder(s.metadata.order_id, a.target % 2 ? 150 : 300, 'Guest refund', staff); break;
    case 'external': if (s?.payment_status === 'paid') {
      const remaining = s.amount_total - refunds.filter(r => r.payment_intent === s.payment_intent).reduce((n, r) => n + r.amount, 0);
      if (remaining) {
        const refund = { id: `re_judge_${refunds.length}`, payment_intent: s.payment_intent, amount: remaining, status: 'succeeded', metadata: {} };
        refunds.push(refund); queue(refund, 'refund.created');
      }
      break;
    } break;
    case 'webhook': if (events.length) { const event = events[a.target % events.length]; await deliver(event.object, event.type); } break;
    case 'refund-event': if (refunds.length) await deliver(refunds[a.target % refunds.length], 'refund.updated'); break;
    case 'expire': if (s?.status === 'open') { s.status = 'expired'; queue(s, 'checkout.session.expired'); sql.query("UPDATE main.orders SET hold_expires_at=at(-60) WHERE property_id=1 AND id=$1", [s.metadata.order_id]); } break;
    case 'cron': await tick(); break;
    case 'leave': break; // The guest closes the tab; no event is delivered.
    default: throw new Error(`Unknown action ${a.kind}`);
  }
}

type Order = { id: string; permit_id: string; status: string; amount_cents: number; kind: string; quantity: number; new_ends_at: string; previous_ends_at: string | null };
async function violations(): Promise<string[]> {
  const errors: string[] = [];
  const orders: Order[] = sql.query('SELECT * FROM orders').rows;
  const local: { order_id: string; amount_cents: number; status: string; stripe_refund_id: string | null }[] = sql.query('SELECT * FROM refunds').rows;
  const permits: { id: string; status: string; starts_at: string; ends_at: string }[] = sql.query('SELECT * FROM permits').rows;
  for (const s of sessions) {
    const order = orders.find(o => o.id === s.metadata.order_id);
    const remote = refunds.filter(r => r.payment_intent === s.payment_intent && r.status === 'succeeded');
    const total = remote.reduce((n, r) => n + r.amount, 0);
    const localTotal = local.filter(r => r.order_id === order?.id && r.status === 'succeeded').reduce((n, r) => n + r.amount_cents, 0);
    if (s.payment_status === 'paid' && order?.status !== 'paid' && total !== s.amount_total) errors.push(`I1 ${s.id}: paid ${s.amount_total}, order ${order?.status}, refunded ${total}`);
    if (total > (s.payment_status === 'paid' ? s.amount_total : 0) || localTotal !== total) errors.push(`I3 ${s.id}: local refunds ${localTotal}, Stripe ${total}, paid ${s.amount_total}`);
    for (const r of remote) if (!local.some(l => l.stripe_refund_id === r.id && l.amount_cents === r.amount && l.status === r.status)) errors.push(`I3 ${r.id}: Stripe refund missing or different locally`);
    // Only a checkout whose link reached the guest can still take money.
    if (order?.status === 'void' && s.status === 'open' && reachable.has(s.url)) errors.push(`I5 ${s.id}: payable Stripe session for void order`);
  }
  // Independent duration arithmetic catches duplicate extension grants, even if order status looks right.
  for (const p of permits) {
    const applied = orders.filter(o => o.permit_id === p.id && o.status === 'paid');
    const initial = applied.find(o => o.kind === 'initial');
    if (initial) {
      const expected = Date.parse(initial.new_ends_at) + applied.filter(o => o.kind === 'extension').reduce((n, o) => n + o.quantity * 60_000, 0);
      if (p.ends_at !== new Date(expected).toISOString()) errors.push(`I1 ${p.id}: time granted ${p.ends_at}, expected ${new Date(expected).toISOString()}`);
    }
  }
  const duplicates = sql.query("SELECT plate,lower(email),count(*) FROM permits WHERE source='online' AND status='active' AND ends_at>at(0) GROUP BY plate,lower(email) HAVING count(*)>1");
  if (duplicates.rows.length) errors.push(`I2 duplicate active car: ${JSON.stringify(duplicates.rows)}`);
  const occupancy = sql.query("SELECT s.capacity,(SELECT count(*) FROM permits p WHERE (p.status='active' AND p.ends_at>at(0)) OR EXISTS(SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending' AND o.hold_expires_at>at(0) AND (p.status='pending' OR o.kind='extension'))) AS used FROM settings s");
  if (occupancy.rows[0].used > occupancy.rows[0].capacity) errors.push(`I4 occupancy ${JSON.stringify(occupancy.rows[0])}`);
  if (local.some(r => r.status === 'pending')) errors.push('I5 pending local refund after recovery');
  return errors;
}

async function replay(actions: Action[], capacity: number) {
  await reset(capacity);
  try {
    const unexpected: string[] = [];
    for (const a of actions) {
      try { await act(a); } catch (error) {
        // User refusals and injected provider failures are legitimate actions, not judge failures.
        const e = error as { code?: string; type?: string; message?: string };
        if (!e.code && !e.type) unexpected.push(`Unexpected ${a.kind}: ${e.message}`);
      }
    }
    const recovery = await quiet();
    return [...unexpected, ...recovery, ...await violations()];
  } finally {
    await flushIncidents();
    sql.close();
    db.stop();
    db = startDatabase();
    sql = openSql(db.file);
  }
}

function random(seed: number) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
}
const action = (kind: string, target = 0, fault: Fault = 'none', caps = false): Action => ({ kind, target, fault, caps });

it('recovers a paid guest who never returns and whose webhook stays lost', async () => {
  const actions = [action('book'), action('pay'), action('leave')];
  expect(await replay(actions, 1), JSON.stringify({ seed: 'lost-webhook', actions })).toEqual([]);
});

it('reconciles a Stripe dashboard refund with a permanently lost refund webhook', async () => {
  const actions = [action('book'), action('pay'), action('external')];
  expect(await replay(actions, 2), JSON.stringify({ seed: 2, actions })).toEqual([]);
});

it('leaves no payable checkout when Stripe creates one but its response is lost', async () => {
  const actions = [action('book', 0, 'after')];
  expect(await replay(actions, 1), JSON.stringify({ seed: 24, actions })).toEqual([]);
});

it('judges 240 reproducible messy payment sequences and shrinks each violation class', async () => {
  const kinds = ['book', 'double', 'pay', 'pay', 'return', 'resume', 'release', 'extend', 'cancel', 'refund', 'external', 'webhook', 'refund-event', 'expire', 'cron', 'leave'];
  const failures: { seed: number; capacity: number; actions: Action[]; errors: string[] }[] = [];
  for (let seed = 1; seed <= 240; seed++) {
    const next = random(seed);
    const capacity = 1 + (next() >>> 16) % 2;
    const actions = [action('book'), action('pay')];
    for (let i = 0; i < 12; i++) actions.push(action(kinds[(next() >>> 16) % kinds.length], (next() >>> 16) % 6,
      (['none', 'none', 'none', 'before', 'after'] as const)[(next() >>> 16) % 5], Boolean((next() >>> 16) % 2)));
    const errors = await replay(actions, capacity);
    if (errors.length) failures.push({ seed, capacity, actions, errors });
  }
  // Keep every failing seed; reduce a representative of each invariant without hiding other failures.
  const representatives = new Map<string, typeof failures[number]>();
  for (const failure of failures) for (const error of failure.errors) {
    const invariant = error.split(' ')[0];
    if (!representatives.has(invariant)) representatives.set(invariant, failure);
  }
  for (const [invariant, failure] of representatives) {
    let shortest = failure.actions;
    for (let i = 0; i < shortest.length;) {
      const candidate = shortest.filter((_, index) => index !== i);
      if ((await replay(candidate, failure.capacity)).some(e => e.startsWith(invariant + ' '))) { shortest = candidate; i = 0; }
      else i++;
    }
    console.log('MINIMAL PAYMENT VIOLATION', JSON.stringify({ invariant, seed: failure.seed, capacity: failure.capacity, actions: shortest, errors: await replay(shortest, failure.capacity) }));
  }
  console.log('PAYMENT FAILING SEEDS', JSON.stringify(failures.map(f => ({ seed: f.seed, errors: f.errors }))));
  expect(failures.length, `PAYMENT VIOLATIONS (all seeds and actions): ${JSON.stringify(failures)}`).toBe(0);
}, 240_000);

