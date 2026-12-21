import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { Client } from 'pg';
import Stripe from 'stripe';
import { z } from 'zod';
import { connectionOptions, provision, StaffSetupError } from './setup-supabase';
import { staffEmailDomain } from '../lib/server/staff-email-domain';
import { createdService, deployedEnv, findService, lightsailTarget, overrides, runAws, serviceOrigin, stableSecrets, type Aws } from './hosting';
import { deploy } from './deploy';
import { backupProblem } from './supabase-backups';

const events = [
  'checkout.session.completed', 'checkout.session.expired', 'refund.created',
  'refund.updated', 'refund.failed', 'charge.refund.updated',
] satisfies Stripe.WebhookEndpointCreateParams.EnabledEvent[];
const loopback = ['localhost', '127.0.0.1', '[::1]'];

function origin(value: string) {
  if (!URL.canParse(value) || /[?#]/.test(value)) return undefined;
  const url = new URL(value);
  if (!url.username && !url.password && url.pathname === '/' && ['https:', 'http:'].includes(url.protocol)) return url;
}

function postgresUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['postgres:', 'postgresql:'].includes(url.protocol) && Boolean(url.hostname && url.username && url.password && url.pathname.length > 1);
}

function caPem(value: string) {
  const pem = value.replaceAll('\\n', '\n').trim();
  const certificates = /-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
  try {
    return !pem.replace(certificates, '').trim() && [...pem.matchAll(certificates)].map(([cert]) => new X509Certificate(cert)).length > 0;
  } catch {
    return false;
  }
}

function supabasePublicKey(value: string) {
  if (/^sb_publishable_[\w-]+$/.test(value)) return true;
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return false;
  try {
    return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString()).role === 'anon';
  } catch {
    return false;
  }
}

const config = z.looseObject({
  DATABASE_URL: z.string().refine(postgresUrl),
  DATABASE_URL_DIRECT: z.string().refine(value => !value || postgresUrl(value)).optional(),
  DATABASE_CA_CERT: z.string().refine(value => !value || caPem(value)).optional(),
  NEXT_PUBLIC_SUPABASE_URL: z.string().refine(value => origin(value)?.protocol === 'https:'),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().refine(supabasePublicKey),
  STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/),
  STAFF_EMAIL: z.union([z.email(), z.literal('')]).optional(),
  SUPABASE_SECRET_KEY: z.string().optional(),
  NEXT_PUBLIC_SITE_URL: z.string().refine(value => {
    const site = origin(value);
    return !value || Boolean(site && (site.protocol === 'https:' || loopback.includes(site.hostname)));
  }).optional(),
  MAIL_SECRET_KEY: z.string().refine(value => !value || value.length >= 32).optional(),
});
const locations = {
  DATABASE_URL: 'Use Supabase Dashboard > Connect > Transaction pooler and substitute your database password.',
  DATABASE_URL_DIRECT: 'Use Supabase Dashboard > Connect > Direct or Session pooler, or leave it blank.',
  DATABASE_CA_CERT: 'Leave it blank to use the bundled Supabase CA. If you need a custom CA, provide a valid PEM.',
  NEXT_PUBLIC_SUPABASE_URL: 'Use the HTTPS project origin from Supabase Dashboard > Project Settings > Data API.',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'Use the Publishable or legacy anon key from Supabase Dashboard > Project Settings > API Keys.',
  STRIPE_SECRET_KEY: 'Use an sk_test_, rk_test_, sk_live_, or rk_live_ key from Stripe Dashboard > Developers > API keys.',
  STAFF_EMAIL: 'Use the email for the staff login. Setup creates it if needed.',
  SUPABASE_SECRET_KEY: 'Use a secret key (sb_secret_...) or legacy service_role key from Supabase Dashboard > Project Settings > API Keys. Setup only; never deployed.',
  NEXT_PUBLIC_SITE_URL: "Use the property's own domain, or leave blank to use the Lightsail address.",
  MAIL_SECRET_KEY: 'Use the original value of at least 32 characters from .env.local, or leave it blank to have setup generate one.',
} satisfies Record<keyof typeof config.shape, string>;

type Env = Readonly<Record<string, string | undefined>>;
type Endpoint = Pick<Stripe.WebhookEndpoint, 'id' | 'livemode' | 'url' | 'secret'>;
type Dependencies = {
  stripe: (key: string) => {
    list: () => AsyncIterable<Endpoint>;
    create: (params: Stripe.WebhookEndpointCreateParams) => Promise<Endpoint>;
    update: (id: string, params: Stripe.WebhookEndpointUpdateParams) => Promise<unknown>;
    del: (id: string) => Promise<unknown>;
  };
  aws: Aws;
  checkBackups: (env: Env) => Promise<string | undefined>;
  deploy: (cwd: string) => Promise<void>;
  fetch: typeof fetch;
  checkDatabase: (env: Env) => Promise<boolean>;
  provision: (env: Env) => Promise<unknown>;
  log: (message: string) => void;
};

class SetupError extends Error {}

function databaseAccessError(error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^(?:ERR_(?:TLS|SSL)_[A-Z0-9_]{1,80}|CERT_[A-Z_]{1,80}|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|UNABLE_TO_VERIFY_LEAF_SIGNATURE|INVALID_CA)$/.test(code)) {
    return `Could not establish a secure database connection (${code}).`;
  }
  return 'Could not verify database access. Check DATABASE_URL and DATABASE_URL_DIRECT in Supabase Dashboard > Connect.';
}

function replaceEnvFile(path: string, contents: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function saveEnv(path: string, original: string, updates: Record<string, string>) {
  const pending = new Map(Object.entries(updates));
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const assignment = /^([\t ]*(?:export[\t ]+)?)([\w.-]+)([\t ]*=[\t ]*)(?:"[\s\S]*?"|'[\s\S]*?'|`[\s\S]*?`|[^\r\n#]*)([\t ]*(?:#[^\r\n]*)?)(?=\r?$)/gm;
  let next = original.replace(assignment, (line, prefix: string, name: string, equals: string, comment: string) => {
    const value = updates[name];
    if (!Object.hasOwn(updates, name)) return line;
    pending.delete(name);
    return `${prefix}${name}${equals}${value}${comment.startsWith('#') ? ' ' : ''}${comment}`;
  });
  if (pending.size) {
    if (next && !next.endsWith('\n')) next += newline;
    for (const [name, value] of pending) next += `${name}=${value}${newline}`;
  }
  if (next === original) return original;
  const parsed = parseEnv(next);
  if (Object.entries(updates).some(([name, value]) => parsed[name] !== value)) {
    throw new SetupError('Check .env.local for invalid or unclosed quoted assignments.');
  }
  if ((existsSync(path) ? readFileSync(path, 'utf8') : '') !== original) {
    throw new SetupError('.env.local changed during setup. Review it before retrying.');
  }
  replaceEnvFile(path, next);
  return next;
}

export async function setup(cwd: string, deps: Dependencies, inherited: Env = {}) {
  let step = 'preflight (.env.local)';
  try {
    const path = join(cwd, '.env.local');
    let original = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const local = parseEnv(original);
    const result = config.safeParse(local);
    const invalid = overrides.filter(name => local[name] || inherited[name])
      .map(name => `${name} must be unset for hosted setup. Remove the local test override.`);
    if (!result.success) for (const issue of result.error.issues) {
      const name = issue.path[0] as keyof typeof locations;
      invalid.push(`${name} is missing or invalid. ${locations[name]}`);
    }
    let domain = 'avantstay.com';
    try { domain = staffEmailDomain(local.STAFF_EMAIL_DOMAIN) ?? domain; }
    catch (error) { invalid.push((error as Error).message); }
    if (local.STAFF_EMAIL && !local.SUPABASE_SECRET_KEY?.trim()) invalid.push('SUPABASE_SECRET_KEY is required when STAFF_EMAIL is set.');
    if (local.STAFF_EMAIL && !local.STAFF_EMAIL.toLowerCase().endsWith('@' + domain)) invalid.push('STAFF_EMAIL must use @' + domain + '.');
    let target: ReturnType<typeof lightsailTarget> | undefined;
    try { target = lightsailTarget(local); }
    catch (error) { invalid.push((error as Error).message); }
    if (!result.success || !target || invalid.length) throw new SetupError(invalid.join('\n'));
    const refs = ['NEXT_PUBLIC_SUPABASE_URL', 'DATABASE_URL', 'DATABASE_URL_DIRECT'].flatMap(name => {
      if (!local[name]) return [];
      const url = new URL(local[name]);
      const ref = url.hostname.match(/^(?:db\.)?([\w-]+)\.supabase\.co$/)?.[1]
        ?? (url.hostname.endsWith('.pooler.supabase.com') ? decodeURIComponent(url.username).match(/^postgres\.([\w-]+)$/)?.[1] : undefined);
      return ref ? [ref] : [];
    });
    if (new Set(refs).size > 1) throw new SetupError('NEXT_PUBLIC_SUPABASE_URL, DATABASE_URL and DATABASE_URL_DIRECT refer to different Supabase projects.');
    const env: Record<string, string | undefined> = { ...local };
    const stripe = deps.stripe(result.data.STRIPE_SECRET_KEY);
    const live = /^(sk|rk)_live_/.test(result.data.STRIPE_SECRET_KEY);
    const endpoints: Endpoint[] = [];
    const checks = await Promise.allSettled([
      deps.checkDatabase(env),
      deps.fetch(new URL('/auth/v1/settings', result.data.NEXT_PUBLIC_SUPABASE_URL), {
        headers: { apikey: result.data.NEXT_PUBLIC_SUPABASE_ANON_KEY }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      }),
      (async () => { for await (const endpoint of stripe.list()) endpoints.push(endpoint); })(),
      findService(deps.aws, target),
      live ? deps.checkBackups(env) : Promise.resolve(undefined),
    ] as const);
    const [db, auth, payment, hosting, backups] = checks;
    if (db.status === 'rejected' || !db.value) {
      invalid.push(databaseAccessError(db.status === 'rejected' ? db.reason : undefined));
    }
    if (auth.status === 'rejected' || !auth.value.ok) invalid.push('Supabase Auth did not accept the key. Check NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in Project Settings.');
    if (payment.status === 'rejected') invalid.push('Stripe could not list webhook endpoints. Check STRIPE_SECRET_KEY and grant Webhook Endpoints Write for a restricted key.');
    if (hosting.status === 'rejected') invalid.push(/NoCredentials/.test(String(hosting.reason))
      ? 'Sign in to AWS with aws login.' : 'Could not check the Lightsail container service. Check your AWS access and region.');
    if (backups.status === 'rejected') invalid.push('Could not check Supabase backups. Try again before going live.');
    else if (backups.value) invalid.push(backups.value);
    if (invalid.length) throw new SetupError(invalid.join('\n'));

    step = 'prepare Lightsail service';
    let service = hosting.status === 'fulfilled' ? hosting.value : undefined;
    const remote = deployedEnv(service);
    const remoteOverrides = overrides.filter(name => remote[name]);
    if (remoteOverrides.length) throw new SetupError(`Remove hosted test overrides from Lightsail: ${remoteOverrides.join(', ')}.`);
    const changed = stableSecrets.filter(name => env[name] && remote[name] && env[name] !== remote[name]);
    if (changed.length) throw new SetupError(`Local settings differ from the running app: ${changed.join(', ')}. Keep the existing values before retrying.`);
    if (!service) {
      service = createdService(await deps.aws(['lightsail', 'create-container-service', '--region', target.region,
        '--service-name', target.service, '--power', 'nano', '--scale', '1', '--output', 'json']));
    }
    const save = (updates: Record<string, string>) => {
      original = saveEnv(path, original, updates);
      Object.assign(env, updates);
    };
    step = 'select Lightsail site address';
    const specified = origin(result.data.NEXT_PUBLIC_SITE_URL ?? '');
    const customSite = specified?.protocol === 'https:' && !loopback.includes(specified.hostname) ? specified.origin : undefined;
    const site = customSite ?? serviceOrigin(service);
    if (!site) throw new SetupError('Lightsail did not return a public service address. Check the container service in the Lightsail console and rerun setup.');
    if (!customSite) save({ NEXT_PUBLIC_SITE_URL: site });
    else env.NEXT_PUBLIC_SITE_URL = site;

    step = 'save local secrets';
    save({ STAFF_EMAIL_DOMAIN: domain });
    for (const name of stableSecrets) if (!env[name] && remote[name]) {
      save({ [name]: remote[name] });
      deps.log(`Kept the existing ${name} from the running app.`);
    }
    save(Object.fromEntries([...stableSecrets, 'CRON_SECRET'].filter(name => !env[name])
      .map(name => [name, randomBytes(32).toString('hex')])));

    step = 'configure Stripe webhook';
    const url = `${site}/api/stripe/webhook`;
    const sameUrl = endpoints.filter(endpoint => endpoint.livemode === live && endpoint.url === url);
    const existing = env.STRIPE_WEBHOOK_SECRET && sameUrl.find(endpoint => endpoint.id === env.STRIPE_WEBHOOK_ENDPOINT_ID);
    let webhookId: string;
    if (existing) {
      webhookId = existing.id;
      await stripe.update(webhookId, { enabled_events: events, disabled: false });
    } else {
      const created = await stripe.create({ url, enabled_events: events });
      if (!/^whsec_[\w-]+$/.test(created.secret ?? '') || !/^we_[\w-]+$/.test(created.id) || !created.secret) {
        throw new SetupError('Stripe did not return a valid signing secret and endpoint ID.');
      }
      webhookId = created.id;
      save({ STRIPE_WEBHOOK_SECRET: created.secret, STRIPE_WEBHOOK_ENDPOINT_ID: webhookId });
    }
    step = 'provision database and cron';
    await deps.provision(env);
    step = 'deploy Lightsail app';
    await deps.deploy(cwd);
    step = 'remove replaced Stripe webhooks';
    for (const endpoint of sameUrl) if (endpoint.id !== webhookId) await stripe.del(endpoint.id);
    deps.log(`Deployed ${site} in Stripe ${live ? 'LIVE' : 'TEST'} mode.`);
    deps.log(`Enable Supabase Auth sign-ups, configure the signup hook and confirmation email, and set the Auth Site URL to ${site}.`);
    deps.log('In staff Settings, configure capacity, rates and timezone. Save Brevo credentials and send a test email.');
    deps.log('Make a test purchase, then print the sign from Staff > Signage.');
  } catch (error) {
    const detail = (error instanceof SetupError || error instanceof StaffSetupError) ? `\n${error.message}` : '';
    throw new Error(`Setup failed at ${step}.${detail}\nAfter addressing the issue, re-running npm run setup is safe.`);
  }
}

async function withDatabase<T>(env: Env, operation: (client: Client) => Promise<T>) {
  const client = new Client({ ...connectionOptions(env), connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    return await operation(client);
  } finally {
    await client.end();
  }
}

async function main() {
  const cwd = process.cwd();
  await setup(cwd, {
    stripe: key => {
      const endpoints = new Stripe(key, { timeout: 10_000, maxNetworkRetries: 2 }).webhookEndpoints;
      return {
        list: () => endpoints.list({ limit: 100 }),
        create: params => endpoints.create(params),
        update: (id, params) => endpoints.update(id, params),
        del: id => endpoints.del(id),
      };
    },
    aws: runAws,
    checkBackups: env => backupProblem(env, fetch),
    deploy: cwd => deploy(cwd),
    fetch,
    checkDatabase: async env => {
      if (env.DATABASE_URL_DIRECT) {
        await withDatabase({ ...env, DATABASE_URL_DIRECT: undefined }, client => client.query('SELECT 1'));
      }
      return withDatabase(env, async client => (await client.query('SELECT 1')).rowCount === 1);
    },
    provision: env => withDatabase(env, client => provision(client, env)),
    log: console.log,
  }, process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
