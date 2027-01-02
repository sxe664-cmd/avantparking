// Test doubles only: every listener binds to loopback and this script is never imported by the app.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import Stripe from 'stripe';
import { withProperty } from '../lib/db';
import { accountEncryptionKey, encryptAccountSecret } from '../lib/server/account-cipher';
import { saveStripeAccount } from '../lib/server/property-records';
import { closeDatabase, openDatabase, transaction, transactionAcrossProperties } from '../lib/sqlite';
import { seedOtherProperties } from '../tests/sqlite/harness';
import { assertPortsAvailable, fakeMail, fakeStripe, ports, recoveryStaffEmail, urls } from '../tests/e2e/local-stack';
import { verifyStripeAccount } from './setup-supabase';

// Build and runtime share the same port-derived public values, including LOCAL_* overrides.
const publicEnv = {
  NEXT_PUBLIC_SITE_URL: urls.app,
  NEXT_PUBLIC_SUPABASE_URL: urls.auth,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fake-anon-key',
};

async function command(file: string, args: string[], env = process.env) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'inherit', windowsHide: true, env });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${file} exited with ${code ?? signal}`)));
  });
}

async function buildStandalone() {
  await command(process.execPath, ['node_modules/next/dist/bin/next', 'build'], { ...process.env, ...publicEnv, __NEXT_TEST_MODE: 'true' });
  await mkdir('.next/standalone/public', { recursive: true });
  await cp('public', '.next/standalone/public', { recursive: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  await cp('.next/static', '.next/standalone/.next/static', { recursive: true });
  for (const name of ['.env', '.env.production', '.env.local', '.env.production.local']) {
    await rm(`.next/standalone/${name}`, { force: true });
  }
}

const staffId = '11111111-1111-4111-8111-111111111111';
const outsiderId = '22222222-2222-4222-8222-222222222222';
const recoveryStaffId = '33333333-3333-4333-8333-333333333333';

async function body(req: IncomingMessage) { let value = ''; for await (const chunk of req) value += chunk; return value; }
function json(res: ServerResponse, value: unknown, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }

type SignupHookResult = { error?: { http_code: number; message: string } };

export function createFakeAuthServer(signupHook?: (email: string) => Promise<SignupHookResult>) {
  const authEmails = new Map([[staffId, 'staff@avantstay.com'], [outsiderId, 'outsider@example.test'], [recoveryStaffId, recoveryStaffEmail]]);
  const authPasswords = new Map([...authEmails.keys()].map(id => [id, 'test-password']));
  const recoveryTokens = new Map<string, string>();
  const confirmationTokens = new Map<string, string>();
  const metadata = new Map<string, { name?: string }>();
  function user(id: string) {
    const now = new Date().toISOString();
    return {
      id, aud: 'authenticated', role: 'authenticated', email: authEmails.get(id),
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: metadata.get(id) ?? {}, created_at: now,
      ...(!confirmationTokens.has(id) ? { email_confirmed_at: now } : {}),
    };
  }
  function token(id: string) { const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url'); return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: id, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now()/1000)+3600, iat: Math.floor(Date.now()/1000) })}.fake-signature`; }
  function identity(value: string) { try { return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString()).sub as string; } catch { return ''; } }
  function userId(email: unknown) {
    if (typeof email !== 'string') return undefined;
    return [...authEmails].find(([, address]) => address.toLowerCase() === email.toLowerCase())?.[0];
  }
  function session(id: string) {
    return { access_token: token(id), refresh_token: token(id), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now()/1000)+3600, user: user(id) };
  }
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://localhost');
      const version = req.headers['x-supabase-api-version'];
      if (version === '2024-01-01') res.setHeader('X-Supabase-Api-Version', version);
      if (url.pathname === '/auth/v1/settings') return json(res, {});
      if (url.pathname === '/auth/v1/.well-known/jwks.json') return json(res, { keys: [] });
      if (url.pathname === '/auth/v1/signup' && req.method === 'POST') {
        const { email, password, data } = JSON.parse(await body(req));
        if (typeof email !== 'string' || typeof password !== 'string') return json(res, {}, 400);
        if (!signupHook) throw new Error('Fake signup requires the signup hook');
        const { error } = await signupHook(email);
        if (error) return json(res, { message: error.message }, error.http_code);
        if (userId(email)) return json(res, { code: 'user_already_exists', message: 'User already registered' }, 422);
        const id = randomUUID();
        authEmails.set(id, email);
        authPasswords.set(id, password);
        metadata.set(id, typeof data?.name === 'string' ? { name: data.name } : {});
        confirmationTokens.set(id, randomUUID());
        return json(res, user(id));
      }
      if (url.pathname === '/auth/v1/resend' && req.method === 'POST') {
        const { email, type } = JSON.parse(await body(req));
        const id = userId(email);
        if (type !== 'signup') return json(res, { message: 'Expected signup' }, 400);
        if (id && confirmationTokens.has(id)) confirmationTokens.set(id, randomUUID());
        return json(res, {});
      }
      if (url.pathname === '/__test/confirmation' && req.method === 'GET') {
        const id = userId(url.searchParams.get('email') ?? '');
        const token_hash = id && confirmationTokens.get(id);
        return token_hash ? json(res, { token_hash }) : json(res, {}, 404);
      }
      if (url.pathname === '/auth/v1/admin/users' && req.method === 'POST') {
        const { id = randomUUID(), email, password } = JSON.parse(await body(req));
        if (typeof email !== 'string' || typeof password !== 'string') return json(res, {}, 400);
        if (typeof id !== 'string' || authEmails.has(id)) return json(res, {}, 409);
        authEmails.set(id, email);
        authPasswords.set(id, password);
        return json(res, user(id));
      }
      if (url.pathname.startsWith('/auth/v1/admin/users/') && req.method === 'DELETE') {
        const id = url.pathname.split('/').at(-1)!;
        authEmails.delete(id);
        authPasswords.delete(id);
        confirmationTokens.delete(id);
        metadata.delete(id);
        return json(res, {});
      }
      if (url.pathname === '/auth/v1/token') {
        const input = JSON.parse(await body(req));
        const refresh = url.searchParams.get('grant_type') === 'refresh_token';
        const id = refresh ? identity(input.refresh_token) : userId(input.email);
        if (!id || !authEmails.has(id) || (!refresh && input.password !== authPasswords.get(id))) return json(res, { code: 'invalid_credentials', message: 'Invalid fake credentials' }, 400);
        if (confirmationTokens.has(id)) return json(res, { code: 'email_not_confirmed', message: 'Email not confirmed' }, 400);
        return json(res, session(id));
      }
      if (url.pathname === '/auth/v1/admin/generate_link' && req.method === 'POST') {
        const input = JSON.parse(await body(req));
        const id = userId(input.email);
        if (input.type !== 'recovery' || !id) return json(res, { message: 'Expected recovery and an existing fake user' }, 400);
        const hashed_token = randomUUID();
        recoveryTokens.set(hashed_token, id);
        return json(res, { hashed_token, verification_type: 'recovery' });
      }
      if (url.pathname === '/auth/v1/verify' && req.method === 'POST') {
        const input = JSON.parse(await body(req));
        if (input.type === 'email') {
          const id = [...confirmationTokens].find(([, hash]) => hash === input.token_hash)?.[0];
          if (!id) return json(res, { code: 'otp_expired', message: 'Invalid fake confirmation token' }, 403);
          confirmationTokens.delete(id);
          return json(res, session(id));
        }
        const id = recoveryTokens.get(input.token_hash);
        if (input.type !== 'recovery' || !id) return json(res, { code: 'otp_expired', message: 'Invalid fake recovery token' }, 403);
        recoveryTokens.delete(input.token_hash);
        return json(res, session(id));
      }
      if (url.pathname === '/auth/v1/user') {
        const id = identity((req.headers.authorization ?? '').replace('Bearer ', ''));
        if (!authEmails.has(id)) return json(res, { message: 'Invalid token' }, 401);
        if (req.method === 'PUT') {
          const { password } = JSON.parse(await body(req));
          if (typeof password !== 'string' || password.length < 8) {
            return json(res, { code: 'weak_password', message: 'Weak fake password', weak_password: { reasons: ['length'] } }, 422);
          }
          if (password === authPasswords.get(id)) return json(res, { code: 'same_password', message: 'Same fake password' }, 422);
          authPasswords.set(id, password);
        }
        return json(res, user(id));
      }
      if (url.pathname === '/auth/v1/logout') return res.writeHead(204).end();
      json(res, { error: 'Unknown fake Auth endpoint' }, 404);
    } catch (error) { json(res, { error: String(error) }, 500); }
  });
}

export function buildFakeStripeWebhook(session: Record<string, unknown>, secret: string) {
  const timestamp = Math.floor(Date.now() / 1_000);
  const payload = JSON.stringify({
    id: `evt_${randomUUID()}`, object: 'event', api_version: Stripe.API_VERSION,
    created: timestamp, livemode: false, pending_webhooks: 1,
    type: 'checkout.session.completed', data: { object: session },
  });
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return { payload, signature: `t=${timestamp},v1=${signature}` };
}

export function createFakeStripeServer(
  webhookUrl: string,
  webhookSecret: string,
  onWebhookResponse?: (response: Response) => Promise<void>,
) {
  const sessions = new Map<string, Record<string, unknown>>();
  // Each secret key is its own Stripe account: a session or refund is visible only to the key that created it,
  // so a call made with another property's key fails here as it would at Stripe.
  const sessionKeys = new Map<string, string>();
  const refundKeys = new Map<string, string>();
  type Endpoint = { id: string; object: 'webhook_endpoint'; url: string; secret: string; status: 'enabled'; enabled_events: string[] };
  const endpoints = new Map<string, Map<string, Endpoint>>();
  const deliveries: { url: string; eventType: string; sessionId: string; status: number }[] = [];
  const missing = (res: ServerResponse) => json(res, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such object' } }, 404);
  const idempotency = new Map<string, unknown>();
  const refunds = new Map<string, { id: string; created: number; payment_intent: string | null }>();
  return createServer(async (req, res) => {
    try {
      const origin = `http://localhost:${req.socket.localPort}`;
      const { pathname: path, searchParams } = new URL(req.url!, origin);
      const account = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (path === '/v1/account' && !Object.values(fakeStripe.keys).some(key => key === account) && account !== fakeStripe.restrictedKey) {
        return json(res, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided', code: 'api_key_invalid' } }, 401);
      }
      if (path === '/v1/account' && req.method === 'GET') {
        const restricted = account === fakeStripe.restrictedKey;
        const number = restricted ? 3 : Object.entries(fakeStripe.keys).find(([, key]) => key === account)![0];
        return json(res, { id: `acct_${number}`, object: 'account', charges_enabled: !restricted,
          requirements: { disabled_reason: restricted ? 'requirements.past_due' : null } });
      }
      if (path === '/__test/webhook-deliveries' && req.method === 'GET') return json(res, deliveries);
      const idempotencyKey = String(req.headers['idempotency-key'] ?? '');
      // Stripe keeps idempotency keys per account.
      const key = idempotencyKey && `${account}:${idempotencyKey}`;
      if (req.method === 'POST' && key && idempotency.has(key)) return json(res, idempotency.get(key));
      const save = (value: unknown) => { if (key) idempotency.set(key, value); json(res, value); };
      if (path === '/v1/checkout/sessions' && req.method === 'POST') {
        if (account === fakeStripe.restrictedKey) return json(res, { error: { type: 'invalid_request_error',
          message: 'Your account cannot currently make live charges.', code: 'account_invalid' } }, 400);
        const form = new URLSearchParams(await body(req));
        const id = `cs_test_${randomUUID()}`;
        const orderId = form.get('metadata[order_id]');
        const session = {
          id, object: 'checkout.session', status: 'open', payment_status: 'unpaid',
          payment_intent: null, amount_total: Number(form.get('line_items[0][price_data][unit_amount]')),
          currency: 'usd', metadata: orderId === null ? {} : { order_id: orderId },
          client_reference_id: form.get('client_reference_id'), expires_at: Number(form.get('expires_at')),
          success_url: form.get('success_url'), cancel_url: form.get('cancel_url'),
          url: `${origin}/checkout/${id}`,
        };
        sessions.set(id, session);
        sessionKeys.set(id, account);
        return save(session);
      }
      if (path === '/v1/webhook_endpoints' && req.method === 'GET') {
        const data = [...(endpoints.get(account)?.values() ?? [])].map(endpoint => ({ id: endpoint.id, object: endpoint.object, url: endpoint.url, status: endpoint.status, enabled_events: endpoint.enabled_events }));
        return json(res, { object: 'list', data, has_more: false, url: '/v1/webhook_endpoints' });
      }
      if (path === '/v1/webhook_endpoints' && req.method === 'POST') {
        const form = new URLSearchParams(await body(req));
        const events = [...form].filter(([name]) => /^enabled_events\[(?:\d*)\]$/.test(name)).map(([, event]) => event);
        if (!events.length) return json(res, { error: { type: 'invalid_request_error', code: 'parameter_missing',
          param: 'enabled_events', message: 'Missing required param: enabled_events.' } }, 400);
        const endpoint: Endpoint = { id: `we_${randomUUID()}`, object: 'webhook_endpoint',
          url: String(form.get('url')), secret: `whsec_${randomUUID()}`, status: 'enabled', enabled_events: events };
        if (!endpoints.has(account)) endpoints.set(account, new Map());
        endpoints.get(account)!.set(endpoint.id, endpoint);
        return save(endpoint);
      }
      if (path.startsWith('/v1/webhook_endpoints/')) {
        const id = path.split('/').at(-1)!;
        const endpoint = endpoints.get(account)?.get(id);
        if (!endpoint) return missing(res);
        if (req.method === 'DELETE') {
          endpoints.get(account)!.delete(id);
          return json(res, { id, object: 'webhook_endpoint', deleted: true });
        }
        if (req.method === 'POST') {
          const form = new URLSearchParams(await body(req));
          if (form.has('url')) endpoint.url = form.get('url')!;
        }
        const publicEndpoint = { id: endpoint.id, object: endpoint.object, url: endpoint.url, status: endpoint.status, enabled_events: endpoint.enabled_events };
        return save(publicEndpoint);
      }
      if (path.startsWith('/__test/session-key/') && req.method === 'GET') {
        return json(res, { key: sessionKeys.get(path.slice('/__test/session-key/'.length)) ?? null });
      }
      if (path.startsWith('/v1/checkout/sessions/')) {
        const sessionId = path.split('/')[4];
        const session = sessions.get(sessionId);
        if (!session || sessionKeys.get(sessionId) !== account) return missing(res);
        if (path.endsWith('/expire')) {
          if (session.status !== 'open') {
            return json(res, { error: { message: 'Checkout Session is no longer open', type: 'invalid_request_error' } }, 400);
          }
          session.status = 'expired';
          session.url = null;
        }
        return save(session);
      }
      if (path === '/v1/refunds' && req.method === 'GET') {
        const paymentIntent = searchParams.get('payment_intent');
        const createdSince = Number(searchParams.get('created[gte]'));
        const limit = Number(searchParams.get('limit') ?? 10);
        const matching = [...refunds.values()].reverse().filter(refund => refundKeys.get(refund.id) === account &&
          refund.created >= createdSince && (!paymentIntent || refund.payment_intent === paymentIntent));
        const cursor = searchParams.get('starting_after');
        const remaining = matching.slice(matching.findIndex(refund => refund.id === cursor) + 1);
        return json(res, { object: 'list', has_more: remaining.length > limit, url: path, data: remaining.slice(0, limit) });
      }
      if (path === '/v1/refunds') {
        const form = new URLSearchParams(await body(req));
        const refundId = form.get('metadata[parking_refund_id]');
        const paidWith = [...sessions].find(([, session]) => session.payment_intent === form.get('payment_intent'))?.[0];
        if (!paidWith || sessionKeys.get(paidWith) !== account) return missing(res);
        const refund = {
          id: `re_${randomUUID()}`, object: 'refund', status: 'succeeded', currency: 'usd',
          created: Math.floor(Date.now() / 1_000), amount: Number(form.get('amount')),
          payment_intent: form.get('payment_intent'),
          metadata: refundId === null ? {} : { parking_refund_id: refundId },
        };
        refunds.set(refund.id, refund);
        refundKeys.set(refund.id, account);
        return save(refund);
      }
      if (path.startsWith('/v1/refunds/')) {
        const id = path.split('/').at(-1)!;
        if (!refunds.has(id) || refundKeys.get(id) !== account) return missing(res);
        return json(res, refunds.get(id));
      }
      if (path.startsWith('/checkout/')) {
        const session = sessions.get(path.split('/')[2]); if (!session) return json(res, { error: 'Missing fake checkout' }, 404);
        if (req.method === 'POST') {
          const action = new URLSearchParams(await body(req)).get('action');
          if (action === 'pay' && session.status === 'open') {
            session.status = 'complete';
            session.payment_status = 'paid';
            session.payment_intent = `pi_${randomUUID()}`;
            session.url = null;
            const sessionAccount = sessionKeys.get(String(session.id))!;
            const registered = endpoints.get(sessionAccount);
            const destinations = registered ? [...registered.values()]
              : sessionAccount !== fakeStripe.keys[2] && sessionAccount !== fakeStripe.restrictedKey ? [{ url: webhookUrl, secret: webhookSecret, enabled_events: ['checkout.session.completed'] }] : [];
            for (const endpoint of destinations) {
              if (!endpoint.enabled_events.some(event => event === '*' || event === 'checkout.session.completed')) continue;
              const { payload, signature } = buildFakeStripeWebhook(session, endpoint.secret);
              const response = await fetch(endpoint.url, {
                method: 'POST', body: payload,
                headers: { 'content-type': 'application/json', 'stripe-signature': signature },
              });
              deliveries.push({ url: endpoint.url, eventType: 'checkout.session.completed', sessionId: String(session.id), status: response.status });
              await onWebhookResponse?.(response);
              if (!response.ok) return json(res, { error: 'Application rejected signed fake webhook' }, 502);
            }
            res.writeHead(303, { Location: String(session.success_url).replace('{CHECKOUT_SESSION_ID}', String(session.id)) }); return res.end();
          }
          if (action === 'cancel') { res.writeHead(303, { Location: String(session.cancel_url) }); return res.end(); }
          if (action === 'decline') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<h1>Fake Stripe: card declined</h1><a href="'+origin+path+'">Try again</a>'); }
          return json(res, { error: 'Fake checkout is not payable' }, 400);
        }
        res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(`<h1>Fake Stripe hosted checkout</h1><p>Test double. No real money.</p><p>$${(Number(session.amount_total)/100).toFixed(2)}</p><form method="post"><button name="action" value="pay">Pay</button><button name="action" value="decline">Decline</button><button name="action" value="cancel">Cancel</button></form>`);
      }
      json(res, { error: 'Unknown fake Stripe endpoint' }, 404);
    } catch (error) { json(res, { error: String(error) }, 500); }
  });
}

async function runLocalStack() {
  const server = process.env.APP_SERVER ?? 'dev';
  if (server !== 'dev' && server !== 'standalone' && server !== 'docker') {
    throw new Error('APP_SERVER must be dev, standalone or docker');
  }
  if (server === 'docker' && !process.env.APP_IMAGE) throw new Error('APP_IMAGE is required for APP_SERVER=docker');
  await assertPortsAvailable(Object.values(ports));
  const site = urls.app;
  const webhookSecret = 'whsec_local_fake_only';
  const databaseDirectory = resolve('artifacts', `local-db-${process.pid}`);
  const databaseFile = join(databaseDirectory, 'app.sqlite');
  const auth = createFakeAuthServer(async email => email.toLowerCase().endsWith('@avantstay.com')
    ? {}
    : { error: { http_code: 403, message: 'Use your @avantstay.com work email.' } });
  await mkdir('artifacts', { recursive: true });
  const emails: unknown[] = [];
  // One write at a time, so two emails arriving together never interleave in the file. Readers retry a half-written file.
  let emailsSaved = Promise.resolve();
  // A failed write must not fail every later one, so each write waits for the last whether or not it succeeded.
  const saveEmails = () => (emailsSaved = emailsSaved.catch(() => undefined).then(() => writeFile('artifacts/emails.json', JSON.stringify(emails, null, 2))));
  await saveEmails();
  const stripe = createFakeStripeServer(site + '/api/stripe/webhook', webhookSecret, async response => {
    await writeFile('artifacts/last-webhook.json', JSON.stringify({ status: response.status, body: await response.text() }));
  });
  const mailEnv = { SMTP_LOGIN: fakeMail.login, SMTP_KEY: fakeMail.key, MAIL_FROM: fakeMail.address };
  const smtp = new SMTPServer({
    secure: false,
    disabledCommands: ['STARTTLS'],
    onAuth(auth, _session, callback) {
      if (auth.username !== mailEnv.SMTP_LOGIN || auth.password !== mailEnv.SMTP_KEY) {
        return callback(new Error('Invalid fake SMTP credentials'));
      }
      callback(null, { user: auth.username });
    },
    onData(stream, session, callback) {
      void simpleParser(stream, { skipImageLinks: true }).then(async message => {
        emails.push({ subject: message.subject, text: message.text, html: message.html || '', from: message.from?.value[0],
          to: session.envelope.rcptTo.map(recipient => recipient.address),
          idempotencyKey: message.messageId, id: randomUUID() });
        await saveEmails();
        callback();
      }).catch(callback);
    },
  });
  let app: ChildProcess | undefined = undefined;
  const containerName = `avantparking-e2e-${process.pid}`;
  let stopping = false;
  let databaseDirectoryCreated = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      if (server === 'docker') {
        await command('docker', ['stop', containerName]).catch(error => console.error('Could not stop test container:', error));
      }
      if (app.exitCode === null && app.signalCode === null) {
        const child = app;
        await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill(); });
      }
    }
    for (const server of [auth, stripe]) server.closeAllConnections();
    await Promise.all([auth, stripe, smtp].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    if (databaseDirectoryCreated) await rm(databaseDirectory, { recursive: true, force: true });
  }
  try {
    await mkdir(databaseDirectory);
    databaseDirectoryCreated = true;
    await chmod(databaseDirectory, 0o777);
    // The real Sense28 logo, so screenshots show what guests and staff see. Other test properties keep the AvantStay fallback.
    const logo = await readFile('assets/properties/sense28.webp');
    openDatabase(databaseFile);
    try {
      transactionAcrossProperties(tx => {
        tx.query(`INSERT INTO main.properties(id,slug,name,timezone,created_at,setup_completed_at,logo,logo_type)
          VALUES (1,'sense28','Sense28','America/New_York',$1,$1,$2,'image/webp')`, [tx.now, logo]);
        tx.query(`INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,hourly_max_hours,
          overnight_durations,timezone,reminder_minutes,notify_expiring,notify_expired)
          VALUES (1,1,20,300,2000,12,'[1,2,3,4,5,7]','America/New_York',30,1,1)`);
        tx.query('INSERT INTO main.staff(user_id,email,property_id) VALUES($1,$2,1),($3,$4,1)',
          [staffId, 'staff@avantstay.com', recoveryStaffId, recoveryStaffEmail]);
        seedOtherProperties(tx);
      });
      for (const [server, listenPort] of [[auth,ports.auth],[stripe,ports.stripe],[smtp,ports.smtp]] as const) {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(listenPort, '127.0.0.1', () => { server.off('error', reject); resolve(); });
        });
      }
      const secretKey = fakeStripe.keys[1];
      const verified = await verifyStripeAccount(secretKey, { STRIPE_API_BASE: urls.stripe });
      const ciphertext = encryptAccountSecret(secretKey, 'stripe:1:secret-key', accountEncryptionKey(fakeStripe.accountSecret));
      await withProperty(1, async () => transaction(tx => {
        const chargesEnabled = verified.charges_enabled === true;
        const disabledReason = verified.requirements?.disabled_reason ?? null;
        saveStripeAccount(tx, { ciphertext, livemode: false, stripeAccountId: verified.id, checkedAt: tx.now,
          chargesEnabled, disabledReason, staffId: 'system' });
        // The local bootstrap matches the old seed, which allowed checkout before webhook registration.
        tx.query('UPDATE main.stripe_accounts SET charges_enabled=$1,details_reason=$2,updated_by=NULL WHERE property_id=current_property()',
          [chargesEnabled, disabledReason]);
      }));
    } finally {
      closeDatabase();
    }
    if (server === 'docker') await chmod(databaseFile, 0o666);
    await writeFile('artifacts/local-stack.json', JSON.stringify({ databaseFile, site }));
  } catch (error) {
    console.error('FAKE LOCAL STACK failed to start:', error);
    await stop();
    process.exit(1);
  }
  const appEnv = { ...(process.env.__NEXT_TEST_MODE ? { __NEXT_TEST_MODE: process.env.__NEXT_TEST_MODE } : {}), DATABASE_FILE: server === 'docker' ? '/data/app.sqlite' : databaseFile, ...publicEnv, STAFF_EMAIL_DOMAIN: 'avantstay.com', STRIPE_SECRET_KEY: fakeStripe.keys[1], STRIPE_WEBHOOK_SECRET: webhookSecret, STRIPE_API_BASE: urls.stripe, ...mailEnv, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(ports.smtp), MAIL_SECRET_KEY: fakeStripe.accountSecret, PERMIT_LINK_SECRET: 'local-fake-permit-secret-only', CRON_SECRET: 'local-fake-cron-secret', PORT: String(ports.app), HOSTNAME: '127.0.0.1' };
  const args = server === 'dev'
    ? ['node_modules/next/dist/bin/next', 'dev', '--port', String(ports.app)]
    : server === 'standalone'
      ? ['.next/standalone/server.js']
      : ['run', '--rm', '--network', 'host', '--name', containerName, '-v', `${databaseDirectory}:/data`,
          ...Object.entries(appEnv).filter(([, value]) => value !== undefined).flatMap(([key, value]) => ['-e', `${key}=${value}`]), process.env.APP_IMAGE!];
  app = spawn(server === 'docker' ? 'docker' : process.execPath, args, {
    stdio: 'inherit', windowsHide: true, env: { ...process.env, ...appEnv },
  });
  process.on('SIGINT', () => { void stop().then(() => process.exit()); });
  process.on('SIGTERM', () => { void stop().then(() => process.exit()); });
  app.on('error', error => {
    console.error('FAKE LOCAL STACK could not start Next:', error);
    void stop().finally(() => process.exit(1));
  });
  app.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`FAKE LOCAL STACK: Next exited unexpectedly (code ${code}, signal ${signal}).`);
    void stop().finally(() => process.exit(code || 1));
  });
  console.log(`FAKE LOCAL STACK: app ${site}, Auth ${urls.auth}, Stripe ${urls.stripe}, SMTP ${urls.smtp}; ephemeral database.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--e2e-standalone')) {
    await buildStandalone();
    await command(process.execPath, ['node_modules/@playwright/test/cli.js', 'test'], { ...process.env, APP_SERVER: 'standalone' });
  } else if (process.argv.includes('--build-image')) {
    await command('docker', ['build', '-t', process.env.APP_IMAGE || 'avantparking-e2e',
      '--build-arg', '__NEXT_TEST_MODE=true',
      ...Object.entries(publicEnv).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]), '.']);
  } else {
    await runLocalStack();
  }
}
