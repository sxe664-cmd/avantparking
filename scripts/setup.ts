import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { Client } from 'pg';
import Stripe from 'stripe';
import { z } from 'zod';
import { connectionOptions, provision } from './setup-supabase';

const events = [
  'checkout.session.completed', 'checkout.session.expired', 'refund.created',
  'refund.updated', 'refund.failed', 'charge.refund.updated',
] satisfies Stripe.WebhookEndpointCreateParams.EnabledEvent[];
const stableSecrets = ['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'] as const;
// The hash lives in the variable name: Vercel returns values encrypted, but names are always readable.
const fingerprintPrefix = 'SETUP_SECRETS_';
const runtimeVars = [
  'DATABASE_URL', 'DATABASE_CA_CERT', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SITE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', ...stableSecrets, 'CRON_SECRET',
] as const;
const overrides = ['STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT'] as const;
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
  STAFF_EMAIL: z.email(),
  NEXT_PUBLIC_SITE_URL: z.string().refine(value => {
    const site = origin(value);
    return !value || Boolean(site && (site.protocol === 'https:' || loopback.includes(site.hostname)));
  }).optional(),
  MAIL_SECRET_KEY: z.string().refine(value => !value || value.length >= 32).optional(),
});
const locations = {
  DATABASE_URL: 'Use Supabase Dashboard > Connect > Transaction pooler and substitute your database password.',
  DATABASE_URL_DIRECT: 'Use Supabase Dashboard > Connect > Direct or Session pooler, or leave it blank.',
  DATABASE_CA_CERT: 'Use the CA PEM from Supabase Dashboard > Database settings > SSL Configuration, or leave it blank.',
  NEXT_PUBLIC_SUPABASE_URL: 'Use the HTTPS project origin from Supabase Dashboard > Project Settings > Data API.',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'Use the Publishable or legacy anon key from Supabase Dashboard > Project Settings > API Keys.',
  STRIPE_SECRET_KEY: 'Use an sk_test_, rk_test_, sk_live_, or rk_live_ key from Stripe Dashboard > Developers > API keys.',
  STAFF_EMAIL: 'Use the email of a user in Supabase Dashboard > Authentication > Users.',
  NEXT_PUBLIC_SITE_URL: 'Use an HTTPS origin from Vercel > Project > Domains, or leave it blank for automatic discovery.',
  MAIL_SECRET_KEY: 'Use the original value of at least 32 characters from .env.local, or leave it blank for a new installation.',
} satisfies Record<keyof typeof config.shape, string>;

type Env = Readonly<Record<string, string | undefined>>;
type Endpoint = Pick<Stripe.WebhookEndpoint, 'id' | 'livemode' | 'url' | 'secret'>;
type Command = (args: string[], options?: { stdin?: string; interactive?: boolean }) => Promise<string>;
type Dependencies = {
  stripe: (key: string) => {
    list: () => AsyncIterable<Endpoint>;
    create: (params: Stripe.WebhookEndpointCreateParams) => Promise<Endpoint>;
    update: (id: string, params: Stripe.WebhookEndpointUpdateParams) => Promise<unknown>;
    del: (id: string) => Promise<unknown>;
  };
  vercel: Command;
  fetch: typeof fetch;
  checkDatabase: (env: Env) => Promise<boolean>;
  provision: (env: Env) => Promise<unknown>;
  log: (message: string) => void;
};

class SetupError extends Error {}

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

const identifier = z.string().regex(/^[A-Za-z0-9_-]+$/);
const projectLink = z.object({ projectId: identifier, orgId: identifier });
const environmentVariable = z.object({ key: z.string(), type: z.string().optional(), target: z.union([z.string(), z.array(z.string())]).optional() });
const projectEnv = z.object({ envs: z.array(environmentVariable), sharedEnvVars: z.array(environmentVariable).optional() });
const projectDomains = z.object({
  domains: z.array(z.object({
    name: z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/i),
    verified: z.boolean(),
    gitBranch: z.string().nullish(),
    redirect: z.string().nullish(),
    customEnvironmentId: z.string().nullish(),
  })),
  pagination: z.object({ next: z.number().nullish() }).optional(),
});

export async function setup(cwd: string, deps: Dependencies, inherited: Env = {}, adoptSecrets = false) {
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
    if (!result.success || invalid.length) throw new SetupError(invalid.join('\n'));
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
    ] as const);
    const [db, auth, payment] = checks;
    if (db.status === 'rejected') invalid.push('Check DATABASE_URL and DATABASE_URL_DIRECT in Supabase Dashboard > Connect. For TLS errors, set DATABASE_CA_CERT from Database settings > SSL Configuration.');
    else if (!db.value) invalid.push('Create the STAFF_EMAIL user in Supabase Dashboard > Authentication > Users > Add user. Under Sign In / Providers, disable Allow new users to sign up.');
    if (auth.status === 'rejected' || !auth.value.ok) invalid.push('Supabase Auth did not accept the key. Check NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in Project Settings.');
    if (payment.status === 'rejected') invalid.push('Stripe could not list webhook endpoints. Check STRIPE_SECRET_KEY and grant Webhook Endpoints Write for a restricted key.');
    if (invalid.length) throw new SetupError(invalid.join('\n'));

    step = 'link Vercel project';
    const link = join(cwd, '.vercel', 'project.json');
    if (!existsSync(link)) {
      deps.log('Link your Vercel project. Choose No if the CLI offers to pull environment variables.');
      try {
        await deps.vercel(['link'], { interactive: true });
      } finally {
        // Vercel link may pull development variables or refresh its OIDC token in .env.local.
        const changed = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
        if (changed !== original) {
          if (changed !== undefined) {
            const backup = `${path}.${Date.now()}.bak`;
            writeFileSync(backup, changed, { flag: 'wx', mode: 0o600 });
            deps.log(`Saved changed .env.local content to ${backup} before restoring the setup input.`);
          }
          replaceEnvFile(path, original);
        }
      }
    }
    const project = projectLink.parse(JSON.parse(readFileSync(link, 'utf8')));
    const team = project.orgId.startsWith('team_') ? `teamId=${project.orgId}` : '';
    const api = async (path: string, query = ''): Promise<unknown> => {
      const search = [team, query].filter(Boolean).join('&');
      return JSON.parse(await deps.vercel(['api', `${path}${search ? `?${search}` : ''}`, '--raw']));
    };

    step = 'check existing Vercel production secrets';
    const remote = projectEnv.parse(await api(`/v10/projects/${project.projectId}/env`, 'target=production'));
    const production = [...remote.envs, ...(remote.sharedEnvVars ?? [])].filter(entry =>
      entry.target === undefined || [entry.target].flat().includes('production'));
    const remoteOverrides = overrides.filter(name => production.some(entry => entry.key === name));
    if (remoteOverrides.length) throw new SetupError(`Remove hosted test overrides from Vercel production: ${remoteOverrides.join(', ')}.`);
    const fingerprint = () => fingerprintPrefix + createHash('sha256').update(JSON.stringify(stableSecrets.map(name => env[name]))).digest('hex').slice(0, 32).toUpperCase();
    // Vercel cannot change a variable between secret and readable in place.
    const hidden = production.find(entry => entry.key.startsWith('NEXT_PUBLIC_') && entry.type === 'sensitive');
    if (hidden) throw new SetupError(`Remove ${hidden.key} from Vercel production (npx vercel@68 env rm ${hidden.key} production), then rerun setup.`);
    if (production.some(entry => stableSecrets.some(name => name === entry.key))) {
      if (stableSecrets.some(name => !local[name]?.trim())) {
        throw new SetupError('Copy the original .env.local with PERMIT_LINK_SECRET and MAIL_SECRET_KEY from the person who deployed this project. Rotating them breaks existing permit links and the saved Gmail password.');
      }
      const stored = production.filter(entry => entry.key.startsWith(fingerprintPrefix));
      if (stored.length && !stored.some(entry => entry.key === fingerprint())) throw new SetupError('Production secrets fingerprint differs from .env.local. Use the original PERMIT_LINK_SECRET and MAIL_SECRET_KEY.');
      if (!stored.length && !adoptSecrets) throw new SetupError('Production has no secrets fingerprint (set up by hand, or an earlier run was interrupted). Run npm run setup -- --adopt-secrets only if .env.local holds the original PERMIT_LINK_SECRET and MAIL_SECRET_KEY.');
    }
    const save = (updates: Record<string, string>) => {
      original = saveEnv(path, original, updates);
      Object.assign(env, updates);
    };
    step = 'save local secrets';
    save(Object.fromEntries([...stableSecrets, 'CRON_SECRET'].filter(name => !env[name])
      .map(name => [name, randomBytes(32).toString('hex')])));

    step = 'discover Vercel production domain';
    const specified = origin(result.data.NEXT_PUBLIC_SITE_URL ?? '');
    let site = specified?.protocol === 'https:' && !loopback.includes(specified.hostname) ? specified.origin : undefined;
    const deploy = () => deps.vercel(['deploy', '--prod', '--yes']);
    const discover = async () => {
      let next: number | null | undefined;
      let alternative: string | undefined;
      do {
        const query = next ? `production=true&until=${next}` : 'production=true';
        const page = projectDomains.parse(await api(`/v9/projects/${project.projectId}/domains`, query));
        for (const domain of page.domains) {
          if (!domain.verified || domain.gitBranch || domain.redirect || domain.customEnvironmentId) continue;
          if (domain.name.endsWith('.vercel.app')) return `https://${domain.name}`;
          alternative ??= `https://${domain.name}`;
        }
        next = page.pagination?.next;
      } while (next);
      return alternative;
    };
    if (!site) {
      site = await discover();
      if (!site) {
        step = 'bootstrap Vercel production deployment';
        await deploy();
        step = 'discover Vercel production domain';
        site = await discover();
      }
      if (!site) throw new SetupError('Add a verified production domain under Vercel > Project > Domains and rerun setup.');
      save({ NEXT_PUBLIC_SITE_URL: site });
    } else {
      env.NEXT_PUBLIC_SITE_URL = site;
    }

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
    const fingerprintKey = fingerprint();
    env[fingerprintKey] = '1';
    // The fingerprint goes up only after both secrets it describes, so it can never approve values production lacks.
    const afterSecrets = runtimeVars.indexOf('MAIL_SECRET_KEY') + 1;
    for (const name of [...runtimeVars.slice(0, afterSecrets), fingerprintKey, ...runtimeVars.slice(afterSecrets)]) {
      const value = env[name];
      if (!value) continue;
      step = `push Vercel production variable ${name}`;
      const readable = name.startsWith('NEXT_PUBLIC_') || name === fingerprintKey
        || production.some(entry => entry.key === name && entry.type !== undefined && entry.type !== 'sensitive');
      const type = readable ? ['--type', 'config'] : ['--sensitive'];
      await deps.vercel(['env', 'add', name, '--environment', 'production', '--force', '--yes', ...type], { stdin: value });
    }
    step = 'deploy Vercel production';
    await deploy();
    step = 'remove replaced Stripe webhooks';
    for (const endpoint of sameUrl) if (endpoint.id !== webhookId) await stripe.del(endpoint.id);
    deps.log(`Deployed ${site} in Stripe ${live ? 'LIVE' : 'TEST'} mode.`);
    deps.log(`Disable Supabase Auth sign-ups and set the Auth Site URL to ${site}.`);
    deps.log('In staff Settings, configure capacity, rates and timezone. Save Gmail credentials and send a test email.');
    deps.log('Make a test purchase, then print the sign from Staff > Signage.');
  } catch (error) {
    const detail = error instanceof SetupError ? `\n${error.message}` : '';
    throw new Error(`Setup failed at ${step}.${detail}\nAfter addressing the issue, re-running npm run setup is safe.`);
  }
}

function runVercel(cwd: string, args: string[], { stdin, interactive = false }: Parameters<Command>[1] = {}) {
  const npxArgs = ['--yes', 'vercel@68', ...args];
  const windows = process.platform === 'win32';
  // cmd.exe expands percent and shell operators, so only permit these tokens and quote each argument.
  if (!npxArgs.every(arg => /^[A-Za-z0-9_@/.?=&-]+$/.test(arg))) throw new Error('Invalid Vercel argument');
  return new Promise<string>((resolve, reject) => {
    const command = windows ? 'cmd.exe' : 'npx';
    const argv = windows ? ['/d', '/s', '/c', ['npx.cmd', ...npxArgs.map(arg => `"${arg}"`)].join(' ')] : npxArgs;
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID'].includes(name.toUpperCase())) delete env[name];
    }
    const child = spawn(command, argv, { cwd, env, windowsVerbatimArguments: windows, stdio: interactive ? 'inherit' : ['pipe', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stdin?.on('error', reject);
    child.stdin?.end(stdin);
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error('Vercel CLI failed')));
  });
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
    vercel: (args, options) => runVercel(cwd, args, options),
    fetch,
    checkDatabase: async env => {
      const staff = async (client: Client) => (await client.query(
        'SELECT 1 FROM auth.users WHERE lower(email) = lower($1)', [env.STAFF_EMAIL],
      )).rowCount === 1;
      if (env.DATABASE_URL_DIRECT) {
        await withDatabase({ ...env, DATABASE_URL_DIRECT: undefined }, client => client.query('SELECT 1'));
      }
      return withDatabase(env, staff);
    },
    provision: env => withDatabase(env, client => provision(client, env)),
    log: console.log,
  }, process.env, process.argv.includes('--adopt-secrets'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
