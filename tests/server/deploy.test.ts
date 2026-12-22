import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { deploy } from '../../scripts/deploy';
import { buildArgs, overrides, runtimeVars, stableSecrets } from '../../scripts/hosting';

function fixture() {
  const env: Record<string, string> = Object.fromEntries(runtimeVars.map(name => [name, `private-${name}`]));
  env.NEXT_PUBLIC_SITE_URL = 'https://parking.example.com';
  env.DATABASE_URL = 'postgresql://postgres.original:password@aws-0.pooler.supabase.com/postgres';
  env.NEXT_PUBLIC_SUPABASE_URL = 'https://original.supabase.co';
  env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'sb_publishable_example';
  env.STRIPE_SECRET_KEY = 'sk_test_example';
  env.MAIL_SECRET_KEY = 'a'.repeat(32);
  env.MAIL_FROM = 'parking@example.test';
  env.DATABASE_CA_CERT = '';
  env.SLACK_ALERT_WEBHOOK_URL = '';
  env.SETUP_ONLY_SECRET = 'never-deploy-this';
  const image = ':avantparking.app.7';
  const state = {
    found: true, submitted: false, dirty: true, failAws: false,
    push: `Refer to this image as "${image}" in deployments.`,
    deployment: 'ACTIVE', oldImage: false, elapsed: 0, pendingChecks: 0, serviceState: 'RUNNING', backupProblem: undefined as string | undefined,
    saved: {} as Record<string, string>, status: 200, body: { ok: true, release: 'abc123-dirty' } as unknown,
  };
  const files = new Map<string, string>();
  const deps = {
    readFile: vi.fn(() => Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n')),
    writeFile: vi.fn((path: string, content: string, options: { mode: number; flag: 'wx' }) => {
      expect(options).toEqual({ mode: 0o600, flag: 'wx' });
      files.set(path, content);
    }),
    removeFile: vi.fn((path: string) => { files.delete(path); }),
    aws: vi.fn(async (args: string[]) => {
      if (args[1] === 'push-container-image') return state.push;
      if (args[1] === 'create-container-service-deployment') {
        state.submitted = true;
        if (state.failAws) throw new Error('AWS deployment failed');
        return JSON.stringify({ containerService: { nextDeployment: { version: 8, state: 'ACTIVATING' } } });
      }
      // Lightsail lists every deployment; a failed one never becomes the current deployment.
      if (args[1] === 'get-container-service-deployments') {
        return JSON.stringify({ deployments: [{ version: 8, state: state.deployment }, { version: 7, state: 'INACTIVE' }] });
      }
      return JSON.stringify({ containerServices: state.found ? [{
        containerServiceName: 'avantparking', state: state.pendingChecks-- > 0 ? 'PENDING' : state.submitted ? 'RUNNING' : state.serviceState, url: 'https://service.example.com/',
        currentDeployment: { state: 'ACTIVE', containers: {
          app: { image: state.submitted && state.deployment === 'ACTIVE' && !state.oldImage ? image : ':avantparking.app.6', environment: state.saved },
        } },
      }] : [] });
    }),
    docker: vi.fn<(args: string[], extraEnv: Record<string, string>) => Promise<string>>(async () => ''),
    git: vi.fn(async (args: string[]) => args[0] === 'rev-parse' ? 'abc123\n' : state.dirty ? ' M app/page.tsx\n' : ''),
    fetch: vi.fn<typeof fetch>(async () => new Response(JSON.stringify(state.body), { status: state.status })),
    sleep: vi.fn(async (ms: number) => { state.elapsed += ms; }),
    now: () => state.elapsed,
    log: vi.fn<(message: string) => void>(),
    checkBackups: vi.fn<(env: Readonly<Record<string, string | undefined>>) => Promise<string | undefined>>(async () => state.backupProblem),
  };
  return { env, state, files, deps, run: () => deploy('/project', deps) };
}

describe('Lightsail deploy', () => {
  it('builds, deploys a private settings file, waits for the exact image, and proves both origins serve', async () => {
    const f = fixture();
    await f.run();
    expect(f.deps.git.mock.calls).toEqual([[['rev-parse', '--short', 'HEAD']], [['status', '--porcelain']]]);
    expect(f.deps.docker).toHaveBeenCalledWith(
      ['build', '--platform', 'linux/amd64', ...buildArgs.flatMap(name => ['--build-arg', name]), '-t', 'avantparking:abc123-dirty', '/project'],
      Object.fromEntries(buildArgs.map(name => [name, f.env[name]])),
    );
    expect(f.deps.aws).toHaveBeenCalledWith(['lightsail', 'push-container-image', '--region', 'us-east-1', '--service-name', 'avantparking', '--label', 'app', '--image', 'avantparking:abc123-dirty']);
    const [path, content, options] = f.deps.writeFile.mock.calls[0];
    expect(dirname(path)).toBe(tmpdir());
    expect(options).toEqual({ mode: 0o600, flag: 'wx' });
    const json = JSON.parse(content);
    expect(json).toEqual({
      serviceName: 'avantparking',
      containers: { app: {
        image: ':avantparking.app.7', ports: { '3000': 'HTTP' },
        environment: { ...Object.fromEntries(runtimeVars.filter(name => f.env[name]).map(name => [name, f.env[name]])), NODE_ENV: 'production', APP_RELEASE: 'abc123-dirty' },
      } },
      publicEndpoint: { containerName: 'app', containerPort: 3000, healthCheck: { path: '/api/health', successCodes: '200' } },
    });
    for (const name of overrides) expect(json.containers.app.environment).not.toHaveProperty(name);
    expect(json.containers.app.environment).not.toHaveProperty('SETUP_ONLY_SECRET');
    expect(f.deps.aws).toHaveBeenCalledWith(['lightsail', 'create-container-service-deployment', '--region', 'us-east-1', '--cli-input-json', `file://${path}`]);
    expect(f.files.size).toBe(0);
    expect(f.deps.removeFile).toHaveBeenCalledWith(path);
    expect(f.deps.fetch.mock.calls.map(([url]) => url)).toEqual(['https://parking.example.com/api/health', 'https://service.example.com/api/health']);
    expect(f.deps.log).toHaveBeenCalledWith('Deployed abc123-dirty and verified https://parking.example.com');
    const visible = JSON.stringify([f.deps.aws.mock.calls, f.deps.docker.mock.calls.map(([args]) => args), f.deps.git.mock.calls, f.deps.log.mock.calls]);
    for (const value of Object.values(f.env).filter(value => value.startsWith('private-'))) expect(visible).not.toContain(value);
  });

  it('rejects a mismatched database project before checking live backups', async () => {
    const f = fixture();
    f.env.STRIPE_SECRET_KEY = 'sk_live_example';
    f.env.DATABASE_URL = 'postgresql://postgres.other:password@aws-0.pooler.supabase.com/postgres';
    await expect(f.run()).rejects.toThrow('different Supabase projects');
    expect(f.deps.checkBackups).not.toHaveBeenCalled();
    expect(f.deps.aws).not.toHaveBeenCalled();
    expect(f.deps.docker).not.toHaveBeenCalled();
  });

  it.each(stableSecrets)('checks %s against the service after its ready wait', async name => {
    const f = fixture();
    const aws = f.deps.aws.getMockImplementation()!;
    let reads = 0;
    f.deps.aws.mockImplementation(async args => {
      if (args[1] === 'get-container-services' && reads++ === 0) {
        return JSON.stringify({ containerServices: [{ containerServiceName: 'avantparking', state: 'DEPLOYING' }] });
      }
      f.state.saved[name] = 'different-deployed-secret-value-long-enough';
      return aws(args);
    });
    const error = await f.run().catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(f.state.saved[name]);
    expect(f.state.submitted).toBe(false);
  });

  it('rechecks deployed secrets immediately before submitting after a long build', async () => {
    const f = fixture();
    f.deps.docker.mockImplementation(async () => {
      f.state.saved.MAIL_SECRET_KEY = 'changed-during-build-secret-long-enough';
      return '';
    });
    const error = await f.run().catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('MAIL_SECRET_KEY');
    expect((error as Error).message).not.toContain(f.state.saved.MAIL_SECRET_KEY);
    expect(f.state.submitted).toBe(false);
    expect(f.deps.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'sb_secret_browser_leak'],
    ['NEXT_PUBLIC_SITE_URL', 'https://x.example/api/health?token=private'],
    ['NEXT_PUBLIC_SITE_URL', 'https://x.example/?token=private'],
    ['NEXT_PUBLIC_SITE_URL', 'https://user:private@x.example'],
  ])('refuses unsafe %s without printing its value', async (name, value) => {
    const f = fixture();
    f.env[name] = value;
    const error = await f.run().catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(value);
    expect(f.deps.aws).not.toHaveBeenCalled();
    expect(f.deps.docker).not.toHaveBeenCalled();
    expect(f.deps.log).not.toHaveBeenCalled();
  });

  it('removes the deployment file when AWS fails', async () => {
    const f = fixture();
    f.state.failAws = true;
    await expect(f.run()).rejects.toThrow('AWS deployment failed');
    expect(f.files.size).toBe(0);
    expect(f.deps.removeFile).toHaveBeenCalledOnce();
    expect(f.deps.fetch).not.toHaveBeenCalled();
  });

  it('combines missing settings, overrides, and HTTPS errors before any commands', async () => {
    const f = fixture();
    delete f.env.DATABASE_URL;
    delete f.env.CRON_SECRET;
    f.env.NEXT_PUBLIC_SITE_URL = 'http://parking.example.com';
    f.env.SMTP_HOST = 'private-override';
    await expect(f.run()).rejects.toThrow(/Missing settings.*DATABASE_URL.*CRON_SECRET.*Remove local overrides.*SMTP_HOST.*HTTPS/);
    expect(f.deps.aws).not.toHaveBeenCalled();
    expect(f.deps.docker).not.toHaveBeenCalled();
  });

  it.each(overrides)('refuses the %s local override', async name => {
    const f = fixture();
    f.env[name] = 'private-override';
    await expect(f.run()).rejects.toThrow(name);
    expect(f.deps.aws).not.toHaveBeenCalled();
  });

  it.each(stableSecrets)('refuses rotation of %s without exposing either value', async name => {
    const f = fixture();
    f.state.saved[name] = 'deployed-private-value';
    const error = await f.run().catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(f.env[name]);
    expect((error as Error).message).not.toContain('deployed-private-value');
    expect(f.deps.docker).not.toHaveBeenCalled();
  });

  it('directs a missing service to setup', async () => {
    const f = fixture();
    f.state.found = false;
    await expect(f.run()).rejects.toThrow('Run npm run setup');
  });

  it('refuses push output without an image reference', async () => {
    const f = fixture();
    f.state.push = 'Uploaded';
    await expect(f.run()).rejects.toThrow('pushed image reference');
    expect(f.deps.writeFile).not.toHaveBeenCalled();
  });

  it('stops on a failed deployment while explaining the previous deployment keeps serving', async () => {
    const f = fixture();
    f.state.deployment = 'FAILED';
    await expect(f.run()).rejects.toThrow(/FAILED.*previous deployment keeps serving/);
    expect(f.deps.sleep).not.toHaveBeenCalled();
  });

  it('does not accept the previous active image and times out after twenty minutes', async () => {
    const f = fixture();
    f.state.oldImage = true;
    await expect(f.run()).rejects.toThrow(/20 minutes.*Lightsail console/);
    expect(f.state.elapsed).toBe(1_200_000);
    expect(f.deps.sleep).toHaveBeenCalledWith(15_000);
    expect(f.deps.fetch).not.toHaveBeenCalled();
  });

  it.each([[503, { ok: true }], [200, { ok: false }], [200, null], [200, { ok: 'true' }]])('refuses unhealthy HTTP %s and body %j', async (status, body) => {
    const f = fixture();
    f.state.status = status;
    f.state.body = body;
    await expect(f.run()).rejects.toThrow('both public health checks');
    expect(f.deps.log).not.toHaveBeenCalled();
  });

  it('checks the service origin even when the configured site passes', async () => {
    const f = fixture();
    f.deps.fetch.mockResolvedValueOnce(new Response('{"ok":true,"release":"abc123-dirty"}')).mockResolvedValueOnce(new Response('{"ok":false}'));
    await expect(f.run()).rejects.toThrow('both public health checks');
  });

  it('can run again with unchanged stable secrets and unique temporary files', async () => {
    const f = fixture();
    f.state.dirty = false;
    f.state.body = { ok: true, release: 'abc123' };
    f.state.saved = Object.fromEntries(stableSecrets.map(name => [name, f.env[name]]));
    await f.run();
    await f.run();
    const paths = f.deps.writeFile.mock.calls.map(([path]) => path);
    expect(new Set(paths).size).toBe(2);
    expect(f.files.size).toBe(0);
    expect(f.deps.log).toHaveBeenCalledWith('Deployed abc123 and verified https://parking.example.com');
  });

  it('waits for a new service to leave PENDING before pushing the image', async () => {
    const f = fixture();
    f.state.pendingChecks = 2;
    f.state.serviceState = 'READY';
    let pushedWhilePending = false;
    const aws = f.deps.aws.getMockImplementation()!;
    f.deps.aws.mockImplementation(async (args: string[]) => {
      if (args[1] === 'push-container-image' && f.state.pendingChecks >= 0) pushedWhilePending = true;
      return aws(args);
    });
    await f.run();
    expect(pushedWhilePending).toBe(false);
    expect(f.deps.aws.mock.calls.filter(([args]) => args[1] === 'push-container-image')).toHaveLength(1);
  });

  it.each(['DISABLED', 'DELETING', 'UNKNOWN'])('stops when the service is %s and will not become ready', async state => {
    const f = fixture();
    f.state.serviceState = state;
    await expect(f.run()).rejects.toThrow(`The Lightsail container service is ${state}`);
    expect(f.deps.docker).not.toHaveBeenCalled();
  });

  it('refuses a live Stripe key when Supabase backups are off, before building anything', async () => {
    const f = fixture();
    f.env.STRIPE_SECRET_KEY = 'sk_live_example';
    f.state.backupProblem = 'Turn on Supabase backups before going live.';
    await expect(f.run()).rejects.toThrow('Turn on Supabase backups before going live.');
    expect(f.deps.docker).not.toHaveBeenCalled();
    expect(f.state.submitted).toBe(false);
  });

  it('refuses a live Stripe key when the backup check itself fails', async () => {
    const f = fixture();
    f.env.STRIPE_SECRET_KEY = 'rk_live_example';
    f.deps.checkBackups.mockRejectedValueOnce(new Error('network'));
    await expect(f.run()).rejects.toThrow('Could not check Supabase backups');
    expect(f.deps.docker).not.toHaveBeenCalled();
  });

  it('deploys a live key when backups are on, and skips the check for a test key', async () => {
    const live = fixture();
    live.env.STRIPE_SECRET_KEY = 'sk_live_example';
    await live.run();
    expect(live.deps.checkBackups).toHaveBeenCalledOnce();
    const test = fixture();
    await test.run();
    expect(test.deps.checkBackups).not.toHaveBeenCalled();
  });
});


describe('deploy boundary regressions', () => {
  it('refuses a publishable Stripe key before commands', async () => {
    const f = fixture(); f.env.STRIPE_SECRET_KEY = 'pk_test_example';
    await expect(f.run()).rejects.toThrow('STRIPE_SECRET_KEY');
    expect(f.deps.docker).not.toHaveBeenCalled();
  });
  it.each([[0, 'old-release'], [1, 'old-release'], [0, undefined], [1, undefined]])('rejects origin %s returning release %s', async (index, release) => {
    const f = fixture(); f.env.STRIPE_SECRET_KEY = 'sk_test_example';
    f.deps.fetch.mockImplementation(async input => new Response(JSON.stringify({ ok: true,
      release: String(input).includes(index === 0 ? 'parking.example.com' : 'service.example.com') ? release : 'abc123-dirty',
    })));
    await expect(f.run()).rejects.toThrow('both public health checks');
  });
  it('health returns the runtime release and null when absent, without caching', async () => {
    const { GET } = await import('../../app/api/health/route');
    const previous = process.env.APP_RELEASE;
    try {
      process.env.APP_RELEASE = 'abc123';
      const response = GET();
      expect(await response.json()).toEqual({ ok: true, release: 'abc123' });
      expect(response.headers.get('cache-control')).toContain('no-store');
      delete process.env.APP_RELEASE;
      expect(await GET().json()).toEqual({ ok: true, release: null });
    } finally {
      if (previous === undefined) delete process.env.APP_RELEASE;
      else process.env.APP_RELEASE = previous;
    }
  });
});
