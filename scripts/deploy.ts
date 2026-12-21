import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import {
  buildArgs, deployedEnv, findService, lightsailTarget, hostingProblems, serviceReadiness, runAws,
  runtimeVars, serviceOrigin, stableSecrets, type Aws, type ContainerService,
} from './hosting';
import { backupProblem } from './supabase-backups';
import { z } from 'zod';

const deploymentVersion = z.object({ containerService: z.object({ nextDeployment: z.object({ version: z.number() }) }) });
const deploymentList = z.object({ deployments: z.array(z.object({ version: z.number(), state: z.string() })) });

type DeployDeps = {
  aws: Aws;
  docker: (args: string[], extraEnv: Record<string, string>) => Promise<string>;
  git: (args: string[]) => Promise<string>;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
  readFile: (path: string) => string;
  writeFile: (path: string, content: string, options: { mode: number; flag: 'wx' }) => void | Promise<void>;
  removeFile: (path: string) => void | Promise<void>;
  checkBackups: (env: Readonly<Record<string, string | undefined>>) => Promise<string | undefined>;
};

function checkStableSecrets(env: Readonly<Record<string, string>>, service: ContainerService) {
  const saved = deployedEnv(service);
  const changed = stableSecrets.filter(name => saved[name] && saved[name] !== env[name]);
  if (changed.length) throw new Error(`Keep the deployed values for ${changed.join(', ')} in .env.local. Rotating these settings breaks permit links and the saved Brevo key.`);
}

function command(cwd: string, executable: string, args: string[], extraEnv = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env: { ...process.env, ...extraEnv }, shell: false,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.on('error', () => reject(new Error(`${executable} could not start. Check that it is installed and on PATH.`)));
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error(`${executable} failed. Check your local installation and configuration.`)));
  });
}

export async function deploy(cwd: string, injected: Partial<DeployDeps> = {}) {
  const deps: DeployDeps = {
    aws: runAws,
    docker: (args, env) => command(cwd, 'docker', args, env),
    git: args => command(cwd, 'git', args),
    fetch, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: Date.now, log: console.log,
    readFile: path => readFileSync(path, 'utf8'),
    writeFile: (path, content, options) => writeFileSync(path, content, options),
    removeFile: path => rmSync(path, { force: true }),
    checkBackups: env => backupProblem(env, fetch),
    ...injected,
  };
  let env: Record<string, string>;
  try {
    env = Object.fromEntries(Object.entries(parseEnv(deps.readFile(join(cwd, '.env.local'))))
      .filter((entry): entry is [string, string] => entry[1] !== undefined));
  } catch {
    throw new Error('Could not read .env.local. Run npm run setup first.');
  }
  const problems: string[] = [];
  const missing = runtimeVars.filter(name => name !== 'DATABASE_CA_CERT' && name !== 'SLACK_ALERT_WEBHOOK_URL' && !env[name]?.trim());
  if (missing.length) problems.push(`Missing settings in .env.local: ${missing.join(', ')}.`);
  problems.push(...hostingProblems(env, { siteRequired: true }));
  if (problems.length) throw new Error(problems.join(' '));
  // Live money needs a restore point: refuse before anything is built or submitted.
  if (/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? '')) {
    const backups = await deps.checkBackups(env).catch(() => 'Could not check Supabase backups. Try again before going live.');
    if (backups) problems.push(backups);
  }
  if (problems.length) throw new Error(problems.join(' '));

  const target = lightsailTarget(env);
  let service = await findService(deps.aws, target);
  if (!service) throw new Error('The Lightsail container service is missing. Run npm run setup first.');
  // A new service stays PENDING for a few minutes and refuses images until it is READY.
  const readyBy = deps.now() + 15 * 60_000;
  while (serviceReadiness(service.state) !== 'ready') {
    if (serviceReadiness(service.state) === 'blocked') throw new Error(`The Lightsail container service is ${service.state}. Check the Lightsail console.`);
    if (deps.now() >= readyBy) throw new Error('The Lightsail container service was not ready within 15 minutes. Check the Lightsail console.');
    await deps.sleep(15_000);
    const next = await findService(deps.aws, target);
    if (!next) throw new Error('The Lightsail container service is missing. Run npm run setup first.');
    service = next;
  }

  checkStableSecrets(env, service);

  const revision = (await deps.git(['rev-parse', '--short', 'HEAD'])).trim();
  if (!/^[a-f0-9]+$/i.test(revision)) throw new Error('Git did not return a valid release revision.');
  const release = revision + ((await deps.git(['status', '--porcelain'])).trim() ? '-dirty' : '');
  const tag = `avantparking:${release}`;
  // Lightsail runs linux/amd64 images only.
  await deps.docker(['build', '--platform', 'linux/amd64', ...buildArgs.flatMap(name => ['--build-arg', name]), '-t', tag, cwd],
    Object.fromEntries(buildArgs.map(name => [name, env[name]])));
  const pushed = await deps.aws(['lightsail', 'push-container-image', '--region', target.region,
    '--service-name', target.service, '--label', 'app', '--image', tag]);
  const image = pushed.match(/Refer to this image as ["'](:[a-z0-9-]+\.app\.\d+)["'] in deployments\./)?.[1];
  if (!image) throw new Error('Lightsail did not return a pushed image reference. Deployment was not started.');
  service = await findService(deps.aws, target);
  if (!service || serviceReadiness(service.state) !== 'ready') throw new Error('The Lightsail container service is no longer ready. Retry deployment.');
  checkStableSecrets(env, service);
  const environment = Object.fromEntries(runtimeVars.filter(name => env[name]?.trim()).map(name => [name, env[name]]));
  const path = join(tmpdir(), `avantparking-deploy-${randomUUID()}.json`);
  let created: string;
  try {
    await deps.writeFile(path, JSON.stringify({
      serviceName: target.service,
      containers: { app: { image, environment: { ...environment, NODE_ENV: 'production', APP_RELEASE: release }, ports: { '3000': 'HTTP' } } },
      publicEndpoint: { containerName: 'app', containerPort: 3000, healthCheck: { path: '/api/health', successCodes: '200' } },
    }), { mode: 0o600, flag: 'wx' });
    created = await deps.aws(['lightsail', 'create-container-service-deployment', '--region', target.region, '--cli-input-json', `file://${path}`]);
  } finally {
    await deps.removeFile(path);
  }

  // A failed deployment never becomes current (the previous one keeps serving), so follow this deployment by its version.
  const version = deploymentVersion.parse(JSON.parse(created)).containerService.nextDeployment.version;
  const deadline = deps.now() + 20 * 60_000;
  let active;
  while (deps.now() < deadline) {
    const { deployments } = deploymentList.parse(JSON.parse(await deps.aws(['lightsail', 'get-container-service-deployments', '--region', target.region, '--service-name', target.service, '--output', 'json'])));
    const state = deployments.find(deployment => deployment.version === version)?.state;
    if (state === 'FAILED') throw new Error('The Lightsail deployment FAILED. The previous deployment keeps serving. Check the container logs in the Lightsail console.');
    if (state === 'ACTIVE') {
      const current = await findService(deps.aws, target);
      if (current?.state === 'RUNNING' && current.currentDeployment?.containers.app?.image === image) { active = current; break; }
    }
    await deps.sleep(15_000);
  }
  if (!active) throw new Error('Deployment did not become active within 20 minutes. Check the Lightsail console.');
  const origin = serviceOrigin(active);
  if (!origin) throw new Error('Lightsail did not return a service URL. Check the Lightsail console.');
  for (const url of [`${env.NEXT_PUBLIC_SITE_URL.replace(/\/$/, '')}/api/health`, `${origin}/api/health`]) {
    try {
      const response = await deps.fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      const body: unknown = await response.json();
      if (response.status !== 200 || !body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) throw new Error('Unhealthy');
    } catch {
      throw new Error('The deployed app did not pass both public health checks. Check the Lightsail console and site configuration.');
    }
  }
  deps.log(`Deployed ${release} and verified ${env.NEXT_PUBLIC_SITE_URL}`);
}

async function main() {
  await deploy(process.cwd());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
