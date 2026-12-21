import { spawn } from 'node:child_process';
import { z } from 'zod';

/** Generated once and never rotated: rotating them breaks permit links and the saved Brevo SMTP key. */
export const stableSecrets = ['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'] as const;
/** Browser code inlines these at build time, so they are Docker build arguments as well as runtime settings. */
export const buildArgs = ['NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'] as const;
/** Every setting the running container gets. The app reads nothing else at runtime except NODE_ENV and APP_RELEASE, which deploy sets. */
export const runtimeVars = [
  'DATABASE_URL', 'DATABASE_CA_CERT', ...buildArgs, 'STAFF_EMAIL_DOMAIN', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  ...stableSecrets, 'CRON_SECRET', 'SLACK_ALERT_WEBHOOK_URL',
] as const;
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
