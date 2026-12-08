import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { setup } from '../../scripts/setup';

const required = {
  DATABASE_URL: 'postgresql://postgres:private-password@database.example.com/postgres',
  DATABASE_URL_DIRECT: 'postgresql://postgres:private-direct@direct.example.com/postgres',
  NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.example.com',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_example',
  STRIPE_SECRET_KEY: 'rk_test_example',
  STAFF_EMAIL: 'staff@example.com',
};
const site = 'https://parking.vercel.app';
const url = `${site}/api/stripe/webhook`;
const envEndpoint = '/v10/projects/prj_example/env?teamId=team_example&target=production';
const domainEndpoint = '/v9/projects/prj_example/domains?teamId=team_example&production=true';
const events = [
  'checkout.session.completed', 'checkout.session.expired', 'refund.created',
  'refund.updated', 'refund.failed', 'charge.refund.updated',
];
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(extra = '') {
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
    envs: [] as { key: string; target: string[]; type?: string }[],
    hasDomain: true,
    staff: true,
    endpoints: [] as { id: string; livemode: boolean; url: string; secret?: string }[],
    failEnvironment: false,
    linkPullsEnv: false,
    failUpload: '',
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
    async vercel(args, options) {
      seen.push(args.join(' '));
      if (args[0] === 'link') {
        expect(options?.interactive).toBe(true);
        mkdirSync(join(cwd, '.vercel'));
        writeFileSync(join(cwd, '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_example', orgId: 'team_example' }));
        if (remote.linkPullsEnv) write('PERMIT_LINK_SECRET=development\n');
      }
      if (args[1] === envEndpoint) {
        if (remote.failEnvironment) throw new Error(required.DATABASE_URL);
        return JSON.stringify({ envs: remote.envs });
      }
      if (args[1] === domainEndpoint) {
        return JSON.stringify({ domains: remote.hasDomain ? [
          { name: 'preview.vercel.app', gitBranch: 'feature', verified: true },
          { name: 'redirect.vercel.app', redirect: 'parking.vercel.app', verified: true },
          { name: 'parking.vercel.app', verified: true },
        ] : [] });
      }
      if (args[0] === 'env') {
        const existing = remote.envs.find(entry => entry.key === args[2]);
        const readable = args[2].startsWith('NEXT_PUBLIC_') || args[2].startsWith('SETUP_SECRETS_') || existing?.type === 'encrypted';
        expect(args.slice(3)).toEqual(['--environment', 'production', '--force', '--yes', ...(readable ? ['--type', 'config'] : ['--sensitive'])]);
        expect(options?.stdin).toBeTruthy();
        if (remote.failUpload && args[2].startsWith(remote.failUpload)) throw new Error('upload failed');
        uploads.set(args[2], options!.stdin!);
        remote.envs = remote.envs.filter(entry => entry.key !== args[2]);
        remote.envs.push({ key: args[2], target: ['production'], type: readable ? 'encrypted' : 'sensitive' });
      }
      if (args[0] === 'deploy') {
        if (remote.failDeploy) throw new Error('deploy failed');
        remote.hasDomain = true;
        return 'https://parking-ephemeral.vercel.app';
      }
      return '';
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
      expect(env.STAFF_EMAIL).toBe(required.STAFF_EMAIL);
      return remote.staff;
    },
    async provision(env) {
      seen.push('db provision');
      if (remote.failProvision) throw new Error('provision failed');
      expect(env.NEXT_PUBLIC_SITE_URL).toMatch(/^https:\/\//);
      expect(env.CRON_SECRET).toMatch(/^[a-f0-9]{64}$/);
    },
    log: message => logs.push(message),
  };
  return { cwd, write, read, original, seen, logs, uploads, remote, run: (adoptSecrets = false) => setup(cwd, deps, {}, adoptSecrets) };
}

describe('npm run setup', () => {
  it('uploads a legacy anon JWT as readable config and keeps server values secret', async () => {
    const fake = fixture();
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')}.signature`;
    fake.write(fake.original.replace(required.NEXT_PUBLIC_SUPABASE_ANON_KEY, jwt));
    await fake.run();
    expect(fake.uploads.get('NEXT_PUBLIC_SUPABASE_ANON_KEY')).toBe(jwt);
    expect(fake.seen).toContain('env add NEXT_PUBLIC_SUPABASE_ANON_KEY --environment production --force --yes --type config');
    expect(fake.seen).toContain('env add MAIL_SECRET_KEY --environment production --force --yes --sensitive');
  });

  it('rejects different local secrets even with adoption enabled', async () => {
    const fake = fixture();
    await fake.run();
    const secret = parseEnv(fake.read()).PERMIT_LINK_SECRET;
    if (!secret) throw new Error('Missing persisted permit secret');
    fake.write(fake.read().replace(secret, 'another-installation'));
    fake.seen.length = 0;
    await expect(fake.run(true)).rejects.toThrow('fingerprint differs');
    expect(fake.seen.some(command => /^(env |deploy |stripe (create|update|delete)|db provision)/.test(command))).toBe(false);
  });

  it('keeps the readable type of a hand-added variable, which Vercel cannot convert in place', async () => {
    const fake = fixture();
    fake.remote.envs.push({ key: 'DATABASE_URL', target: ['production'], type: 'encrypted' });
    await fake.run();
    expect(fake.seen).toContain('env add DATABASE_URL --environment production --force --yes --type config');
  });

  it('stops before any change when a public variable was saved as a secret', async () => {
    const fake = fixture();
    fake.remote.envs.push({ key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', target: ['production'], type: 'sensitive' });
    await expect(fake.run()).rejects.toThrow('env rm NEXT_PUBLIC_SUPABASE_ANON_KEY production');
    expect(fake.read()).toBe(fake.original);
    expect(fake.seen.some(command => /^(env |deploy |stripe (create|update|delete)|db provision)/.test(command))).toBe(false);
  });

  it('requires explicit adoption of original secrets for a hand-deployed project', async () => {
    const fake = fixture(`PERMIT_LINK_SECRET=original-permit\nMAIL_SECRET_KEY=${'m'.repeat(32)}\n`);
    fake.remote.envs.push({ key: 'PERMIT_LINK_SECRET', target: ['production'] });
    await expect(fake.run()).rejects.toThrow('npm run setup -- --adopt-secrets');
    expect(fake.uploads.size).toBe(0);
    await fake.run(true);
    expect(fake.uploads.get('PERMIT_LINK_SECRET')).toBe('original-permit');
    await expect(fake.run()).resolves.toBeUndefined();
  });

  it.each(['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'])('never adopts blank local %s', async key => {
    const fake = fixture(`PERMIT_LINK_SECRET=original-permit\nMAIL_SECRET_KEY=${'m'.repeat(32)}\n`);
    fake.write(fake.original.replace(new RegExp(`${key}=.*`), `${key}="   "`));
    fake.remote.envs.push({ key: 'PERMIT_LINK_SECRET', target: ['production'] });
    await expect(fake.run(true)).rejects.toThrow();
    expect(fake.uploads.size).toBe(0);
    expect(fake.seen).not.toContain('stripe create');
  });

  it.each(['SETUP_SECRETS_', 'PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY', 'CRON_SECRET'])('recovers after an interrupted %s upload', async name => {
    const fake = fixture();
    fake.remote.failUpload = name;
    await expect(fake.run()).rejects.toThrow(`push Vercel production variable ${name}`);
    const saved = parseEnv(fake.read());
    fake.remote.failUpload = '';
    // Between the first secret and the fingerprint, setup cannot prove the values match and asks.
    const unproven = name === 'MAIL_SECRET_KEY' || name === 'SETUP_SECRETS_';
    if (unproven) await expect(fake.run()).rejects.toThrow('--adopt-secrets');
    await fake.run(unproven);
    expect(fake.uploads.get('PERMIT_LINK_SECRET')).toBe(saved.PERMIT_LINK_SECRET);
    expect(fake.uploads.get('MAIL_SECRET_KEY')).toBe(saved.MAIL_SECRET_KEY);
  });

  it('an interrupted run leaves nothing that later approves replacing another run\'s secrets', async () => {
    const fake = fixture();
    fake.remote.failUpload = 'PERMIT_LINK_SECRET';
    await expect(fake.run()).rejects.toThrow();
    const first = fake.read();
    fake.remote.failUpload = '';
    fake.write(fake.original);
    await fake.run();
    fake.write(first);
    await expect(fake.run()).rejects.toThrow('fingerprint differs');
  });

  it.each(['provision', 'upload', 'deploy'])('keeps the old webhook on %s failure and cleans it up on retry', async failure => {
    const fake = fixture('NEXT_PUBLIC_SITE_URL=https://parking.vercel.app\n');
    fake.remote.endpoints.push({ id: 'we_old', url, livemode: false });
    fake.remote.failProvision = failure === 'provision';
    fake.remote.failUpload = failure === 'upload' ? 'CRON_SECRET' : '';
    fake.remote.failDeploy = failure === 'deploy';
    await expect(fake.run()).rejects.toThrow();
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toContain('we_old');
    expect(fake.seen).not.toContain('stripe delete we_old');
    fake.remote.failProvision = false;
    fake.remote.failUpload = '';
    fake.remote.failDeploy = false;
    await fake.run();
    expect(fake.remote.endpoints.map(endpoint => endpoint.id)).toEqual(['we_test']);
    expect(fake.seen.slice(-2)).toEqual(['deploy --prod --yes', 'stripe delete we_old']);
  });

  it('backs up content changed during Vercel link before restoring the original', async () => {
    const fake = fixture();
    fake.remote.linkPullsEnv = true;
    await fake.run();
    const backups = readdirSync(fake.cwd).filter(name => /^\.env\.local\.\d+\.bak$/.test(name));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(fake.cwd, backups[0]), 'utf8')).toBe('PERMIT_LINK_SECRET=development\n');
    expect(fake.logs.some(message => message.includes(backups[0]))).toBe(true);
    expect(fake.read()).toContain(required.DATABASE_URL);
  });

  it('always rejects named production test overrides before changing resources', async () => {
    const fake = fixture();
    await fake.run();
    fake.remote.envs.push(...['STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT'].map(key => ({ key, target: ['production'] })));
    const before = fake.read();
    fake.seen.length = 0;
    const error = await fake.run().catch((reason: Error) => reason.message);
    for (const name of ['STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT']) expect(error).toContain(name);
    expect(fake.read()).toBe(before);
    expect(fake.seen).toEqual(['db check', 'auth', 'stripe list', `api ${envEndpoint} --raw`]);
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
    for (const name of [...Object.keys(required), 'DATABASE_CA_CERT', 'STRIPE_API_BASE', 'SMTP_HOST', 'SMTP_PORT']) {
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
    await expect(fake.run()).rejects.toThrow(/Authentication > Users > Add user.*disable Allow new users to sign up/);
    expect(fake.seen.sort()).toEqual(['auth', 'db check', 'stripe list']);
    expect(fake.read()).toBe(fake.original);
  });

  it('preserves multiline env values and deploys in order without secrets in arguments or logs', async () => {
    const multiline = 'MISC="first\r\nPERMIT_LINK_SECRET=inside\r\nlast"\r\n# retain this comment\r\n';
    const fake = fixture(`${multiline}NEXT_PUBLIC_SITE_URL=http://localhost:3000\r\n`);
    fake.remote.endpoints.push({ id: 'we_duplicate', url, livemode: false }, { id: 'we_other', url: `${url}/different`, livemode: false });
    await fake.run();
    expect(fake.seen.slice(0, 8)).toEqual([
      'db check', 'auth', 'stripe list', 'link',
      `api ${envEndpoint} --raw`, `api ${domainEndpoint} --raw`,
      'stripe create', 'db provision',
    ]);
    expect(fake.seen.slice(8, -2).every(command => command.startsWith('env add '))).toBe(true);
    expect(fake.seen.slice(-2)).toEqual(['deploy --prod --yes', 'stripe delete we_duplicate']);
    expect(fake.read()).toContain(multiline);
    const saved = parseEnv(fake.read());
    expect(saved.NEXT_PUBLIC_SITE_URL).toBe(site);
    expect(saved.STRIPE_WEBHOOK_ENDPOINT_ID).toBe('we_test');
    const deployed = Object.fromEntries(fake.uploads);
    expect(deployed).toEqual({
      [`SETUP_SECRETS_${createHash('sha256').update(JSON.stringify([saved.PERMIT_LINK_SECRET, saved.MAIL_SECRET_KEY])).digest('hex').slice(0, 32).toUpperCase()}`]: '1',
      DATABASE_URL: required.DATABASE_URL,
      NEXT_PUBLIC_SUPABASE_URL: required.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: required.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      NEXT_PUBLIC_SITE_URL: site,
      STRIPE_SECRET_KEY: required.STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
      PERMIT_LINK_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/),
      MAIL_SECRET_KEY: expect.stringMatching(/^[a-f0-9]{64}$/),
      CRON_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const visible = [...fake.seen, ...fake.logs].join('\n');
    for (const name of ['DATABASE_URL', 'DATABASE_URL_DIRECT', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY', 'CRON_SECRET']) {
      expect(visible).not.toContain(saved[name]);
    }
    expect(visible).toContain(`${site} in Stripe TEST mode`);
    expect(visible).not.toContain('parking-ephemeral.vercel.app');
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
    expect(fake.remote.endpoints).toEqual([{ id: 'we_test', livemode: false, url: 'https://parking.example.com/api/stripe/webhook' }]);
    expect(fake.uploads.get('NEXT_PUBLIC_SITE_URL')).toBe('https://parking.example.com');
  });

  it.each(['PERMIT_LINK_SECRET', 'MAIL_SECRET_KEY'])('stops a fresh clone when production has %s', async key => {
    const fake = fixture();
    fake.remote.envs.push({ key, target: ['production'] });
    fake.remote.linkPullsEnv = true;
    await expect(fake.run()).rejects.toThrow('Copy the original .env.local');
    expect(fake.read()).toBe(fake.original);
    expect(fake.seen.slice(3)).toEqual(['link', `api ${envEndpoint} --raw`]);
  });

  it('stops if it cannot check production secrets and suppresses raw provider errors', async () => {
    const fake = fixture();
    fake.remote.failEnvironment = true;
    const error = await fake.run().catch((reason: Error) => reason.message);
    expect(error).toContain('check existing Vercel production secrets');
    expect(error).toContain('re-running npm run setup is safe');
    expect(error).not.toContain(required.DATABASE_URL);
    expect(fake.read()).toBe(fake.original);
  });

  it('bootstraps a project without a domain and discovers the stable origin before provisioning', async () => {
    const fake = fixture();
    fake.remote.hasDomain = false;
    await fake.run();
    expect(fake.seen.slice(5, 10)).toEqual([
      `api ${domainEndpoint} --raw`, 'deploy --prod --yes',
      `api ${domainEndpoint} --raw`, 'stripe create', 'db provision',
    ]);
    expect(parseEnv(fake.read()).NEXT_PUBLIC_SITE_URL).toBe(site);
    expect(fake.seen.at(-1)).toBe('deploy --prod --yes');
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
