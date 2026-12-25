import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';

/** Generated once and never rotated: rotating them breaks permit links and the saved Stripe keys. */
export const stableSecrets = ['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'] as const;
/** Browser code inlines these at build time, so they are Docker build arguments as well as runtime settings. */
export const buildArgs = ['NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'] as const;
/** Every setting the running container gets. The app reads nothing else at runtime except NODE_ENV and APP_RELEASE, which deploy sets. */
export const runtimeVars = [
  'DATABASE_URL', 'DATABASE_CA_CERT', ...buildArgs, 'STAFF_EMAIL_DOMAIN', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  ...stableSecrets, 'SMTP_LOGIN', 'SMTP_KEY', 'MAIL_FROM', 'CRON_SECRET', 'SLACK_ALERT_WEBHOOK_URL', 'ALERT_EMAIL', 'STAFF_EMAIL_ALLOW',
] as const;
/** Settings whose absence turns a feature off instead of blocking a deploy. */
export const optionalRuntimeVars: readonly string[] = ['DATABASE_CA_CERT', 'SLACK_ALERT_WEBHOOK_URL', 'ALERT_EMAIL', 'STAFF_EMAIL_ALLOW'];
/** Local test overrides that must never reach a hosted container. */
export const overrides = ['STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT'] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** Where the app runs. Both have defaults, so a first property needs neither in .env.local. */
export function lightsailTarget(env: Env) {
  const region = env.AWS_REGION?.trim() || 'us-east-1';
  const service = env.LIGHTSAIL_SERVICE?.trim() || 'avantparking';
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error('AWS_REGION must be an AWS region such as us-east-1.');
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(service)) throw new Error('LIGHTSAIL_SERVICE must be lowercase letters, digits and hyphens.');
  return { region, service };
}

/** Guests reach the site by a domain name, so any IP address or localhost form is local, trailing dot included. */
export function localAddress(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || isIP(host) !== 0;
}

export function origin(value: string) {
  if (!URL.canParse(value) || /[?#]/.test(value)) return undefined;
  const url = new URL(value);
  // The raw text must be only a scheme, host and port, from host characters alone: a path such as /x/.. or \x\.. normalizes away.
  if (/^https?:\/\/[a-z0-9.\-]+(:\d+)?\/?$|^https?:\/\/\[[0-9a-f:.]+\](:\d+)?\/?$/i.test(value) && !url.username && !url.password && url.pathname === '/' && ['https:', 'http:'].includes(url.protocol)) return url;
}

function postgresUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !['host', 'hostaddr', 'port', 'dbname', 'user', 'service'].some(name => url.searchParams.has(name)) && ['postgres:', 'postgresql:'].includes(url.protocol) && Boolean(url.hostname && url.username && url.password && url.pathname.length > 1);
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

const hostingConfig = z.object({
  SMTP_LOGIN: z.string().trim().min(1).max(254).regex(/^\S+$/),
  SMTP_KEY: z.string().trim().min(1).max(1024).regex(/^\S+$/),
  MAIL_FROM: z.email().max(254),
  STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/),
  DATABASE_URL: z.string().refine(postgresUrl),
  DATABASE_URL_DIRECT: z.string().refine(value => !value || postgresUrl(value)).optional(),
  DATABASE_CA_CERT: z.string().refine(value => !value || caPem(value)).optional(),
  NEXT_PUBLIC_SUPABASE_URL: z.string().refine(value => origin(value)?.protocol === 'https:'),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().refine(supabasePublicKey),
  MAIL_SECRET_KEY: z.string().refine(value => !value || value.length >= 32).optional(),
});
const hostingLocations = {
  SMTP_LOGIN: 'Use the Brevo SMTP login.',
  SMTP_KEY: 'Use the Brevo SMTP key.',
  MAIL_FROM: 'Use a sender address verified in Brevo.',
  STRIPE_SECRET_KEY: 'Use an sk_test_, rk_test_, sk_live_, or rk_live_ key from Stripe Dashboard > Developers > API keys.',
  DATABASE_URL: 'Use Supabase Dashboard > Connect > Transaction pooler and substitute your database password.',
  DATABASE_URL_DIRECT: 'Use Supabase Dashboard > Connect > Direct or Session pooler, or leave it blank.',
  DATABASE_CA_CERT: 'Leave it blank to use the bundled Supabase CA. If you need a custom CA, provide a valid PEM.',
  NEXT_PUBLIC_SUPABASE_URL: 'Use the HTTPS project origin from Supabase Dashboard > Project Settings > Data API.',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'Use the Publishable or legacy anon key from Supabase Dashboard > Project Settings > API Keys.',
  MAIL_SECRET_KEY: 'Use the original value of at least 32 characters, or leave it blank for setup to generate one.',
};

export function hostingProblems(env: Env, { siteRequired = false }: { siteRequired?: boolean } = {}): string[] {
  const problems: string[] = [];
  const forbidden = overrides.filter(name => env[name]);
  for (const name of forbidden) problems.push(`Remove local overrides from .env.local: ${name} must be unset for hosted use.`);
  const result = hostingConfig.safeParse(env);
  if (!result.success) for (const issue of result.error.issues) {
    const name = issue.path[0] as keyof typeof hostingLocations;
    problems.push(`${name} is missing or invalid. ${hostingLocations[name]}`);
  }
  const site = env.NEXT_PUBLIC_SITE_URL;
  // At setup a blank or local-development address means: use the Lightsail address.
  const siteOrigin = origin(site ?? '');
  const local = Boolean(siteOrigin && localAddress(siteOrigin.hostname));
  if ((siteRequired || site) && !(local && !siteRequired) && (siteOrigin?.protocol !== 'https:' || local)) {
    problems.push('NEXT_PUBLIC_SITE_URL must be a bare HTTPS origin without a path, query, fragment or credentials.');
  }
  const refs = ['NEXT_PUBLIC_SUPABASE_URL', 'DATABASE_URL', 'DATABASE_URL_DIRECT'].flatMap(name => {
    const value = env[name];
    if (!value || !URL.canParse(value)) return [];
    const url = new URL(value);
    let username: string;
    try { username = decodeURIComponent(url.username); } catch { return []; }
    const ref = url.hostname.match(/^(?:db\.)?([\w-]+)\.supabase\.co$/)?.[1]
      ?? (url.hostname.endsWith('.pooler.supabase.com') ? username.match(/^postgres\.([\w-]+)$/)?.[1] : undefined);
    return ref ? [ref] : [];
  });
  if (new Set(refs).size > 1) problems.push('NEXT_PUBLIC_SUPABASE_URL, DATABASE_URL and DATABASE_URL_DIRECT refer to different Supabase projects.');
  return problems;
}

export function serviceReadiness(state: string): 'ready' | 'waiting' | 'blocked' {
  if (['READY', 'RUNNING'].includes(state)) return 'ready';
  if (['PENDING', 'DEPLOYING', 'UPDATING'].includes(state)) return 'waiting';
  return 'blocked';
}

export type Aws = (args: string[]) => Promise<string>;

const containerService = z.object({
  containerServiceName: z.string(),
  state: z.string(),
  url: z.string().optional(),
  currentDeployment: z.object({
    state: z.string(),
    containers: z.record(z.string(), z.object({ image: z.string().optional(), environment: z.record(z.string(), z.string()).optional() })),
  }).optional(),
});
export type ContainerService = z.infer<typeof containerService>;

/** Reads the service that create-container-service returns. */
export function createdService(output: string): ContainerService {
  return z.object({ containerService }).parse(JSON.parse(output)).containerService;
}

/** The Lightsail container service, or undefined when it does not exist yet. Lists all services so a missing one is not an error. */
export async function findService(aws: Aws, target: ReturnType<typeof lightsailTarget>): Promise<ContainerService | undefined> {
  const out = JSON.parse(await aws(['lightsail', 'get-container-services', '--region', target.region, '--output', 'json']));
  return z.object({ containerServices: z.array(containerService) }).parse(out).containerServices
    .find(service => service.containerServiceName === target.service);
}

/** The settings of the container that is serving now, used to keep stable secrets when .env.local is lost. */
export function deployedEnv(service: ContainerService | undefined): Record<string, string> {
  return service?.currentDeployment?.containers.app?.environment ?? {};
}

/** The public HTTPS origin Lightsail gave the service, without the trailing slash. */
export function serviceOrigin(service: ContainerService | undefined): string | undefined {
  return service?.url ? new URL(service.url).origin : undefined;
}

/**
 * Runs the AWS CLI. A failure reports only the AWS error code, never output that could hold a setting's value.
 * Input that holds secrets goes through a file argument the caller writes, never the command line.
 */
export const runAws: Aws = args => new Promise((resolve, reject) => {
  // Callers parse JSON, so a profile or AWS_DEFAULT_OUTPUT set to text or yaml must not change the format.
  const child = spawn('aws', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, env: { ...process.env, AWS_DEFAULT_OUTPUT: 'json' } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', () => reject(new Error('The AWS CLI is not installed or not on PATH. Install it and sign in with aws login.')));
  child.on('close', code => {
    if (code === 0) return resolve(stdout);
    const awsCode = stderr.match(/An error occurred \((\w+)\)/)?.[1]
      ?? (/credentials|aws login|aws configure/i.test(stderr) ? 'NoCredentials' : undefined);
    reject(new Error(`AWS CLI ${args.slice(0, 2).join(' ')} failed${awsCode ? ` (${awsCode})` : ''}.`));
  });
});


/** Provider-assigned values may be pending only while setup is preparing their creation. */
export function deploymentProblems(env: Env, service: ContainerService | undefined,
  pending: readonly ('NEXT_PUBLIC_SITE_URL' | 'STRIPE_WEBHOOK_SECRET')[] = [], backupProblem?: string): string[] {
  const missing = runtimeVars.filter(name => !optionalRuntimeVars.includes(name)
    && !pending.some(value => value === name) && !env[name]?.trim());
  const problems = missing.length ? [`Missing settings in .env.local: ${missing.join(', ')}.`] : [];
  problems.push(...hostingProblems(env, { siteRequired: !pending.includes('NEXT_PUBLIC_SITE_URL') }));
  try { lightsailTarget(env); } catch (error) { problems.push((error as Error).message); }
  if (service && serviceReadiness(service.state) !== 'ready') {
    problems.push(serviceReadiness(service.state) === 'waiting'
      ? 'Please wait for the current deployment to finish before retrying.'
      : `The Lightsail container service is ${service.state}. Check the Lightsail console.`);
  }
  if (backupProblem) problems.push(backupProblem);
  const remote = deployedEnv(service);
  const remoteOverrides = overrides.filter(name => remote[name]);
  if (remoteOverrides.length) problems.push(`Remove hosted test overrides from Lightsail: ${remoteOverrides.join(', ')}.`);
  const changed = stableSecrets.filter(name => remote[name] && remote[name] !== env[name]);
  if (changed.length) problems.push(`Keep the deployed values for ${changed.join(', ')} in .env.local. Rotating these settings breaks permit links and the saved Stripe keys.`);
  return problems;
}
