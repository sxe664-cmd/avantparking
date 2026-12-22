import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { setup } from '../../scripts/setup';
import { runtimeVars, type ContainerService } from '../../scripts/hosting';

const required = {
  DATABASE_URL: 'postgresql://postgres:private-password@database.example.com/postgres',
  DATABASE_URL_DIRECT: 'postgresql://postgres:private-direct@direct.example.com/postgres',
  NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.example.com',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_example',
  STRIPE_SECRET_KEY: 'rk_test_example',
  SMTP_LOGIN: 'shared-login',
  SMTP_KEY: 'shared-key',
  MAIL_FROM: 'parking@example.test',
  STAFF_EMAIL: 'staff@avantstay.com',
  SUPABASE_SECRET_KEY: 'sb_secret_setup_only',
};
const site = 'https://avantparking.example.cs.amazonlightsail.com';
const url = `${site}/api/stripe/webhook`;
const events = [
  'checkout.session.completed', 'checkout.session.expired', 'refund.created',
  'refund.updated', 'refund.failed', 'charge.refund.updated',
];
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(extra = '', databaseError?: Error) {
  const cwd = mkdtempSync(join(tmpdir(), 'avantparking-setup-'));
  directories.push(cwd);
  const path = join(cwd, '.env.local');
  const write = (content: string) => writeFileSync(path, content);
  const read = () => readFileSync(path, 'utf8');
  const original = Object.entries(required).map(([key, value]) => `${key}=${value}\r\n`).join('') + extra;
  write(original);
  const seen: string[] = [];
  const logs: string[] = [];
  const uploads = new Map<string, string>();
  const remote = {
    service: undefined as ContainerService | undefined,
    backupProblem: undefined as string | undefined,
    noCredentials: false,
    noOrigin: false,
    staff: true,
    endpoints: [] as { id: string; livemode: boolean; url: string; secret?: string }[],
    failEnvironment: false,
    failDeploy: false,
    failProvision: false,
  };
  const deps: Parameters<typeof setup>[1] = {
    stripe: key => {
      const livemode = key.includes('_live_');
      return {
        async *list() {
          seen.push('stripe list');
          yield* remote.endpoints.filter(endpoint => endpoint.livemode === livemode);
        },
        async create(params) {
          seen.push('stripe create');
          expect(params.enabled_events).toEqual(events);
          const suffix = livemode ? 'live' : 'test';
          const endpoint = { id: `we_${suffix}`, livemode, url: params.url };
          remote.endpoints.push(endpoint);
          return { ...endpoint, secret: `whsec_${suffix}` };
        },
        async update(id, params) {
          seen.push(`stripe update ${id}`);
          expect(params).toEqual({ enabled_events: events, disabled: false });
        },
        async del(id) {
          seen.push(`stripe delete ${id}`);
          expect(parseEnv(read()).STRIPE_WEBHOOK_SECRET).toMatch(/^whsec_/);
          remote.endpoints = remote.endpoints.filter(endpoint => endpoint.id !== id);
        },
      };
    },
    async aws(args) {
      seen.push(args.join(' '));
      if (remote.noCredentials) throw new Error('AWS CLI failed (NoCredentials)');
      if (remote.failEnvironment) throw new Error(required.DATABASE_URL);
      if (args[1] === 'get-container-services') return JSON.stringify({ containerServices: remote.service ? [remote.service] : [] });
      expect(args).toEqual(['lightsail', 'create-container-service', '--region', 'us-east-1', '--service-name', 'avantparking', '--power', 'nano', '--scale', '1', '--output', 'json']);
      remote.service = { containerServiceName: 'avantparking', state: 'READY', ...(remote.noOrigin ? {} : { url: site + '/' }) };
      return JSON.stringify({ containerService: remote.service });
    },
    async checkBackups() {
      seen.push('backups');
      return remote.backupProblem;
    },
    async deploy(dir) {
      seen.push('deploy');
      expect(dir).toBe(cwd);
      if (remote.failDeploy) throw new Error('deploy failed');
      const env = parseEnv(read());
      for (const name of runtimeVars) if (env[name]) uploads.set(name, name === 'NEXT_PUBLIC_SITE_URL' ? new URL(env[name]).origin : env[name]);
      remote.service!.currentDeployment = { state: 'ACTIVE', containers: { app: { environment: Object.fromEntries(uploads) } } };
    },
    async fetch(input, init) {
      seen.push('auth');
      expect(String(input)).toBe('https://supabase.example.com/auth/v1/settings');
      expect(init?.headers).toEqual({ apikey: parseEnv(read()).NEXT_PUBLIC_SUPABASE_ANON_KEY });
      return new Response('{}');
    },
    async checkDatabase(env) {
      seen.push('db check');
      expect(env.DATABASE_URL).toBe(required.DATABASE_URL);
      expect(env.STAFF_EMAIL).toBe(parseEnv(read()).STAFF_EMAIL);
      if (databaseError) throw databaseError;
      return remote.staff;
    },
    async provision(env) {
      seen.push('db provision');
      if (remote.failProvision) throw new Error('provision failed');
      expect(env.NEXT_PUBLIC_SITE_URL).toMatch(/^https:\/\//);
      expect(env.SUPABASE_SECRET_KEY).toBe(parseEnv(read()).SUPABASE_SECRET_KEY);
      expect(env.STAFF_EMAIL_DOMAIN).toBe(parseEnv(read()).STAFF_EMAIL_DOMAIN);
      expect(env.CRON_SECRET).toMatch(/^[a-f0-9]{64}$/);
    },
    log: message => logs.push(message),
  };
  return { cwd, write, read, original, seen, logs, uploads, remote, deps, run: () => setup(cwd, deps) };
}

describe('npm run setup', () => {
  it('provisions self-service signup and deploys the same domain without a bootstrap staff account', async () => {
    const fake = fixture();
    fake.write(fake.original.replace(/^STAFF_EMAIL=.*\r?\n/m, '').replace(/^SUPABASE_SECRET_KEY=.*\r?\n/m, ''));
    await fake.run();
    expect(fake.uploads.get('STAFF_EMAIL_DOMAIN')).toBe('avantstay.com');
    expect(parseEnv(fake.read()).STAFF_EMAIL_DOMAIN).toBe('avantstay.com');
  });
  it('accepts a legacy anon JWT', async () => {
    const fake = fixture();
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')}.signature`;
    fake.write(fake.original.replace(required.NEXT_PUBLIC_SUPABASE_ANON_KEY, jwt));
    await fake.run();
    expect(fake.uploads.get('NEXT_PUBLIC_SUPABASE_ANON_KEY')).toBe(jwt);
  });

  it.each(['provision', 'deploy'])('keeps the old webhook on %s failure and cleans it up on retry', async failure => {
    const fake = fixture();
    fake.remote.endpoints.push({ id: 'we_old', url, livemode: false });
    fake.remote.failProvision = failure === 'provision';
    fake.remote.failDeploy = failure === 'deploy';
    await expect(fake.run()).rejects.toThrow();
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toContain('we_old');
    expect(fake.seen).not.toContain('stripe delete we_old');
    fake.remote.failProvision = false;
    fake.remote.failDeploy = false;
    await fake.run();
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toEqual(['we_test']);
    expect(fake.seen.slice(-2)).toEqual(['deploy', 'stripe delete we_old']);
  });

  it('always rejects named production test overrides before changing resources', async () => {
    const fake = fixture();
    await fake.run();
    Object.assign(fake.remote.service!.currentDeployment!.containers.app.environment!, { STRIPE_API_BASE: 'private', SMTP_HOST: 'private', SMTP_PORT: '25' });
    const before = fake.read();
    fake.seen.length = 0;
    const error = await fake.run().catch((reason: Error) => reason.message);
    for (const name of ['STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT']) expect(error).toContain(name);
    expect(fake.read()).toBe(before);
    expect(fake.seen.some(command => /create-container-service|stripe (create|update|delete)|db provision|^deploy$/.test(command))).toBe(false);
  });

  it.each([
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://other.supabase.co'],
    ['DATABASE_URL', 'postgresql://postgres.other:password@aws-0.pooler.supabase.com/postgres'],
    ['DATABASE_URL_DIRECT', 'postgresql://postgres:password@db.other.supabase.co/postgres'],
  ])('rejects a mismatched project in %s before any external call', async (key, value) => {
    const fake = fixture();
    const matching = { ...required, NEXT_PUBLIC_SUPABASE_URL: 'https://original.supabase.co', DATABASE_URL: 'postgresql://postgres.original:password@aws-0.pooler.supabase.com/postgres', DATABASE_URL_DIRECT: 'postgresql://postgres:password@db.original.supabase.co/postgres', [key]: value };
    fake.write(Object.entries(matching).map(([name, entry]) => `${name}=${entry}\n`).join(''));
    await expect(fake.run()).rejects.toThrow('different Supabase projects');
    expect(fake.seen).toEqual([]);
  });

  it('reports all malformed inputs before making any external or local change', async () => {
    const fake = fixture();
    const bad = 'DATABASE_URL_DIRECT=bad\nDATABASE_CA_CERT=bad\nSTRIPE_API_BASE=http://127.0.0.1:1\nSMTP_HOST=private\nSMTP_PORT=25\n';
    fake.write(bad);
    const error = await fake.run().catch((reason: Error) => reason.message);
    for (const name of [...Object.keys(required).filter(name => !['STAFF_EMAIL','SUPABASE_SECRET_KEY'].includes(name)), 'DATABASE_CA_CERT', 'STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT']) {
      expect(error).toContain(`${name} `);
    }
    expect(error).not.toContain('private');
    expect(fake.seen).toEqual([]);
    expect(fake.read()).toBe(bad);
  });

  it('accepts blank test-override lines left over from an older .env.local', async () => {
    const fake = fixture('STRIPE_API_BASE=\r\nSMTP_HOST=\r\nSMTP_PORT=\r\n');
    await expect(fake.run()).resolves.toBeUndefined();
  });

  it('checks live Auth, Stripe, and database access before changing anything', async () => {
    const fake = fixture();
    fake.remote.staff = false;
    await expect(fake.run()).rejects.toThrow('Could not verify database access');
    expect(fake.seen.sort()).toEqual(['auth', 'db check', 'lightsail get-container-services --region us-east-1 --output json', 'stripe list']);
    expect(fake.read()).toBe(fake.original);
  });

  it('reports the database TLS error code without connection details', async () => {
    const fake = fixture('', Object.assign(new Error(`Connection to ${required.DATABASE_URL} failed`), {
      code: 'SELF_SIGNED_CERT_IN_CHAIN',
    }));
    const error: unknown = await fake.run().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', expect.stringContaining('Could not establish a secure database connection (SELF_SIGNED_CERT_IN_CHAIN).'));
    expect(error).toHaveProperty('message', expect.not.stringMatching(/postgres:\/\/|postgresql:\/\/|private-password|DATABASE_CA_CERT/));
    expect(fake.seen.sort()).toEqual(['auth', 'db check', 'lightsail get-container-services --region us-east-1 --output json', 'stripe list']);
    expect(fake.read()).toBe(fake.original);
  });

  it.each(['http://localhost:3000', 'https://127.0.0.2', 'https://localhost.', 'https://app.localhost', 'https://10.0.0.5', 'https://[::ffff:7f00:1]', 'https://[::ffff:127.0.0.1]', 'https://LOCALHOST'])('replaces the local address %s with the Lightsail address', async local => {
    const fake = fixture(`NEXT_PUBLIC_SITE_URL=${local}\n`);
    await fake.run();
    expect(parseEnv(fake.read()).NEXT_PUBLIC_SITE_URL).toBe(site);
  });

  it('preserves multiline env values and deploys in order without secrets in arguments or logs', async () => {
    const multiline = 'MISC="first\r\nPERMIT_LINK_SECRET=inside\r\nlast"\r\n# retain this comment\r\n';
    const fake = fixture(`${multiline}NEXT_PUBLIC_SITE_URL=http://localhost:3000\r\n`);
    fake.remote.endpoints.push({ id: 'we_duplicate', url, livemode: false }, { id: 'we_other', url: `${url}/different`, livemode: false });
    await fake.run();
    expect(fake.seen.slice(0, 7)).toEqual([
      'db check', 'auth', 'stripe list', 'lightsail get-container-services --region us-east-1 --output json',
      'lightsail create-container-service --region us-east-1 --service-name avantparking --power nano --scale 1 --output json',
      'stripe create', 'db provision',
    ]);
    expect(fake.seen.slice(-2)).toEqual(['deploy', 'stripe delete we_duplicate']);
    expect(fake.read()).toContain(multiline);
    const saved = parseEnv(fake.read());
    expect(saved.NEXT_PUBLIC_SITE_URL).toBe(site);
    expect(saved.STRIPE_WEBHOOK_ENDPOINT_ID).toBe('we_test');
    expect(fake.uploads.has('SUPABASE_SECRET_KEY')).toBe(false);
    const deployed = Object.fromEntries(fake.uploads);
    expect(deployed).toEqual({
      DATABASE_URL: required.DATABASE_URL,
      SMTP_LOGIN: required.SMTP_LOGIN,
      SMTP_KEY: required.SMTP_KEY,
      MAIL_FROM: required.MAIL_FROM,
      NEXT_PUBLIC_SUPABASE_URL: required.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: required.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      NEXT_PUBLIC_SITE_URL: site,
      STAFF_EMAIL_DOMAIN: 'avantstay.com',
      STRIPE_SECRET_KEY: required.STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
      PERMIT_LINK_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/),
      MAIL_SECRET_KEY: expect.stringMatching(/^[a-f0-9]{64}$/),
      CRON_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const visible = [...fake.seen, ...fake.logs].join('\n');
    for (const name of ['DATABASE_URL', 'DATABASE_URL_DIRECT', 'SUPABASE_SECRET_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY', 'CRON_SECRET']) {
      expect(visible).not.toContain(saved[name]);
    }
    expect(visible).toContain(`${site} in Stripe TEST mode`);
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toEqual(['we_other', 'we_test']);
  });

  it('reuses local secrets and updates the existing webhook on a second run', async () => {
    const fake = fixture('NEXT_PUBLIC_SITE_URL=https://parking.example.com/\n');
    await fake.run();
    const persisted = fake.read();
    fake.seen.length = 0;
    await fake.run();
    expect(fake.read()).toBe(persisted);
    expect(fake.seen).toContain('stripe update we_test');
    expect(fake.seen).not.toContain('stripe create');
    expect(fake.seen.some(command => command.includes('create-container-service'))).toBe(false);
    expect(fake.remote.endpoints).toEqual([{ id: 'we_test', livemode: false, url: 'https://parking.example.com/api/stripe/webhook' }]);
    expect(fake.uploads.get('NEXT_PUBLIC_SITE_URL')).toBe('https://parking.example.com');
  });

  it.each(['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'])('adopts the existing %s from the running app', async key => {
    const fake = fixture();
    await fake.run();
    const value = fake.uploads.get(key)!;
    fake.write(fake.original);
    fake.seen.length = 0;
    await fake.run();
    expect(parseEnv(fake.read())[key]).toBe(value);
    expect(fake.logs).toContain(`Kept the existing ${key} from the running app.`);
    expect(fake.uploads.get(key)).toBe(value);
  });

  it.each(['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'])('refuses a differing %s without printing its value', async key => {
    const fake = fixture();
    await fake.run();
    const saved = fake.uploads.get(key)!;
    const replacement = 'different-secret-value-that-is-long-enough';
    fake.write(fake.read().replace(saved, replacement));
    fake.seen.length = 0;
    const error = await fake.run().catch((reason: Error) => reason.message);
    expect(error).toContain(key);
    expect(error).not.toContain(saved);
    expect(error).not.toContain(replacement);
    expect(fake.logs.join('\n')).not.toContain(saved);
    expect(fake.seen).not.toContain('deploy');
    expect(fake.seen).not.toContain('stripe create');
  });

  it('stops if it cannot check the service and suppresses provider errors', async () => {
    const fake = fixture();
    fake.remote.failEnvironment = true;
    const error = await fake.run().catch((reason: Error) => reason.message);
    expect(error).toContain('Could not check the Lightsail container service');
    expect(error).not.toContain(required.DATABASE_URL);
    expect(fake.read()).toBe(fake.original);
  });

  it('creates the service when missing and saves its origin', async () => {
    const fake = fixture();
    await fake.run();
    expect(fake.seen.filter(command => command.includes('create-container-service'))).toHaveLength(1);
    expect(parseEnv(fake.read()).NEXT_PUBLIC_SITE_URL).toBe(site);
  });

  it.each(['READY', 'RUNNING'])('accepts an existing %s service that can become ready', async state => {
    const fake = fixture();
    fake.remote.service = { containerServiceName: 'avantparking', state, url: site };
    await fake.run();
    expect(fake.seen).toContain('deploy');
    expect(fake.seen.some(command => command.includes('create-container-service'))).toBe(false);
  });

  it.each(['DISABLED', 'DELETING', 'UNKNOWN'])('refuses an existing %s service before saving or creating anything', async state => {
    const fake = fixture();
    fake.remote.service = { containerServiceName: 'avantparking', state, url: site };
    await expect(fake.run()).rejects.toThrow('Lightsail container service');
    expect(fake.read()).toBe(fake.original);
    expect(fake.seen.some(command => /create-container-service|stripe (create|update|delete)|db provision|^deploy$/.test(command))).toBe(false);
  });

  it.each([
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'sb_secret_browser_leak'],
    ['NEXT_PUBLIC_SITE_URL', 'https://x.example/api/health?token=private'],
    ['NEXT_PUBLIC_SITE_URL', 'https://user:private@x.example'],
  ])('rejects unsafe %s before changing anything', async (name, value) => {
    const fake = fixture();
    const content = fake.original + `${name}=${value}\n`;
    fake.write(content);
    const error = await fake.run().catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(value);
    expect(fake.read()).toBe(content);
    expect(fake.seen).toEqual([]);
  });

  it('reuses an existing service', async () => {
    const fake = fixture();
    fake.remote.service = { containerServiceName: 'avantparking', state: 'RUNNING', url: site };
    await fake.run();
    expect(fake.seen.some(command => command.includes('create-container-service'))).toBe(false);
  });

  it('stops before creating resources when live backups have a problem', async () => {
    const fake = fixture();
    fake.write(fake.original.replace('rk_test_example', 'rk_live_example'));
    fake.remote.backupProblem = 'Enable Supabase backups before going live.';
    await expect(fake.run()).rejects.toThrow(fake.remote.backupProblem);
    expect(fake.seen).toContain('backups');
    expect(fake.seen.some(command => /create-container-service|stripe create|db provision|^deploy$/.test(command))).toBe(false);
    expect(fake.remote.service).toBeUndefined();
  });

  it('skips the backup check for test keys', async () => {
    const fake = fixture();
    fake.remote.backupProblem = 'Backups unavailable';
    await fake.run();
    expect(fake.seen).not.toContain('backups');
  });

  it('reports missing AWS credentials without printing provider details', async () => {
    const fake = fixture();
    fake.remote.noCredentials = true;
    await expect(fake.run()).rejects.toThrow('Sign in to AWS with aws login.');
    expect(fake.read()).toBe(fake.original);
  });

  it('stops clearly when the service has no origin', async () => {
    const fake = fixture();
    fake.remote.noOrigin = true;
    await expect(fake.run()).rejects.toThrow('Lightsail did not return a public service address');
    expect(fake.seen).not.toContain('stripe create');
  });

  it.each(['AWS_REGION', 'LIGHTSAIL_SERVICE'])('rejects an invalid %s before external calls', async key => {
    const fake = fixture(`${key}=INVALID!\n`);
    await expect(fake.run()).rejects.toThrow(key);
    expect(fake.seen).toEqual([]);
  });

  it('creates a live endpoint when switching from test mode and leaves the test endpoint alone', async () => {
    const fake = fixture();
    await fake.run();
    fake.write(fake.read().replace('rk_test_example', 'rk_live_example'));
    fake.seen.length = 0;
    await fake.run();
    expect(fake.seen).toContain('stripe create');
    expect(fake.seen.some(event => event.startsWith('stripe delete') || event.startsWith('stripe update'))).toBe(false);
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toEqual(['we_test', 'we_live']);
    expect(parseEnv(fake.read())).toMatchObject({ STRIPE_WEBHOOK_ENDPOINT_ID: 'we_live', STRIPE_WEBHOOK_SECRET: 'whsec_live' });
    expect(fake.uploads.get('STRIPE_WEBHOOK_SECRET')).toBe('whsec_live');
    expect(fake.logs).toContain(`Deployed ${site} in Stripe LIVE mode.`);
  });
});


describe('setup deployment boundary regressions', () => {
  it.each(['PENDING', 'DEPLOYING', 'UPDATING'])('stops a %s service before any mutations even before secrets become active', async state => {
    const f = fixture();
    f.remote.service = { containerServiceName: 'avantparking', state, url: site };
    await expect(f.run()).rejects.toThrow('wait for the current deployment to finish');
    expect(f.read()).toBe(f.original);
    expect(f.seen.some(command => /create-container-service|stripe (create|update|delete)|db provision|^deploy$/.test(command))).toBe(false);
  });
  it.each(['CRON_SECRET', 'PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'])('refuses whitespace-only %s before creating a service', async name => {
    const f = fixture(name + '="                                "\n');
    await expect(f.run()).rejects.toThrow(name);
    expect(f.read()).toBe(f.original);
    expect(f.seen.some(command => /create-container-service|stripe (create|update|delete)|db provision|^deploy$/.test(command))).toBe(false);
  });
  it.each(['hash#secret', 'hash# with \"double\" and \'single\' quotes', 'both\"and\'quotes', ' spaces = value ', 'escaped\\nvalue', 'actual\nnewline'])('round-trips an adopted secret %j', async value => {
    const f = fixture();
    f.remote.service = { containerServiceName: 'avantparking', state: 'RUNNING', url: site, currentDeployment: {
      state: 'ACTIVE', containers: { app: { environment: { PERMIT_LINK_SECRET: value } } },
    } };
    await f.run();
    expect(parseEnv(f.read()).PERMIT_LINK_SECRET).toBe(value);
  });
});


it('allows a newly created pending service that deploy will wait for', async () => {
  const f = fixture();
  const aws = f.deps.aws;
  f.deps.aws = async args => {
    const output = await aws(args);
    if (args[1] === 'create-container-service') {
      f.remote.service!.state = 'PENDING';
      return JSON.stringify({ containerService: f.remote.service });
    }
    return output;
  };
  await f.run();
  expect(f.seen).toContain('deploy');
});
