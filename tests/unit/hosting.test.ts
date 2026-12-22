import { rootCertificates } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { deploymentProblems, hostingProblems, optionalRuntimeVars, overrides, runtimeVars, serviceReadiness } from '../../scripts/hosting';

const valid = {
  STRIPE_SECRET_KEY: 'sk_test_example',
  SMTP_LOGIN: 'shared-login',
  SMTP_KEY: 'shared-key',
  MAIL_FROM: 'parking@example.test',
  DATABASE_URL: 'postgresql://postgres.original:privatePassword@aws-0.pooler.supabase.com/postgres',
  DATABASE_URL_DIRECT: 'postgres://postgres:privatePassword@db.original.supabase.co/postgres',
  NEXT_PUBLIC_SUPABASE_URL: 'https://original.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_example',
  NEXT_PUBLIC_SITE_URL: 'https://parking.example.com',
};

describe('shared hosting validation', () => {
  it('accepts matching direct and pooler projects, optional empty values and a bare HTTPS site', () => {
    expect(hostingProblems({ ...valid, DATABASE_CA_CERT: '', MAIL_SECRET_KEY: '', SMTP_HOST: '' }, { siteRequired: true })).toEqual([]);
    expect(hostingProblems({ ...valid, DATABASE_URL_DIRECT: '', NEXT_PUBLIC_SITE_URL: '' })).toEqual([]);
  });

  it.each(['https://127.0.0.2', 'https://localhost.', 'https://app.localhost', 'https://[::1]', 'https://10.0.0.5', 'https://0.0.0.0'])('never deploys to the local or IP address %s', site => {
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: site }, { siteRequired: true }).join(' ')).toContain('NEXT_PUBLIC_SITE_URL');
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: site })).toEqual([]);
  });

  it.each(['https://parking.example.com\\x\\..', 'https://parking.example.com\\', 'https://parking.example.com/x/..', 'https://parking.example.com%2f', 'https://parking.example.com:443/x', 'https://user@parking.example.com', 'https://parking.example.com\t'])('refuses %j, which only looks like a bare origin', site => {
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: site }, { siteRequired: true }).join(' ')).toContain('NEXT_PUBLIC_SITE_URL');
  });

  it.each(['https://parking.example.com', 'https://parking.example.com/', 'https://parking.example.com:8443', 'https://Parking.Example.COM'])('accepts the bare origin %s', site => {
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: site }, { siteRequired: true })).toEqual([]);
  });

  it('accepts an uppercase public hostname as a bare origin', () => {
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: 'https://Parking.Example.COM' }, { siteRequired: true })).toEqual([]);
  });

  it('lets setup replace the local development address but never deploys it', () => {
    const env = { ...valid, NEXT_PUBLIC_SITE_URL: 'http://localhost:3000' };
    expect(hostingProblems(env)).toEqual([]);
    expect(hostingProblems(env, { siteRequired: true }).join(' ')).toContain('NEXT_PUBLIC_SITE_URL');
  });

  it('requires the site only when requested by deploy', () => {
    const env = { ...valid, NEXT_PUBLIC_SITE_URL: undefined };
    expect(hostingProblems(env)).toEqual([]);
    expect(hostingProblems(env, { siteRequired: true }).join(' ')).toContain('NEXT_PUBLIC_SITE_URL');
  });

  it.each([
    ['DATABASE_URL', 'https://private.example.com/db'],
    ['DATABASE_URL', 'postgres://postgres@private.example.com/db'],
    ['DATABASE_URL', 'postgres://postgres:private@private.example.com/'],
    ['DATABASE_URL_DIRECT', 'private-invalid-direct-url'],
    ['DATABASE_CA_CERT', 'private-invalid-certificate'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'http://private.example.com'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://private.example.com/path'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://private.example.com?private'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://private:password@x.example'],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'sb_secret_private'],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'private-invalid-key'],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'header.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature'],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'header.bm90LWpzb24.signature'],
    ['MAIL_SECRET_KEY', 'private-too-short'],
    ['NEXT_PUBLIC_SITE_URL', 'http://private.example.com'],
    ['NEXT_PUBLIC_SITE_URL', 'https://private.example.com/path'],
    ['NEXT_PUBLIC_SITE_URL', 'https://private.example.com?token=private'],
    ['NEXT_PUBLIC_SITE_URL', 'https://private.example.com#private'],
    ['NEXT_PUBLIC_SITE_URL', 'https://user:private@x.example'],
    ...overrides.map(name => [name, 'private-override']),
  ])('rejects invalid %s without disclosing the input', (name, value) => {
    const problems = hostingProblems({ ...valid, [name]: value });
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(' ')).toContain(name);
    for (const problem of problems) expect(problem).not.toContain(value);
  });

  it.each(['DATABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'])('requires %s', name => {
    expect(hostingProblems({ ...valid, [name]: undefined }).join(' ')).toContain(name);
  });

  it('accepts legacy anon JWTs and valid certificate bundles with literal or escaped newlines', () => {
    const key = `header.${Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')}.signature`;
    const pem = rootCertificates.slice(0, 2).join('\n');
    for (const certificate of [pem, pem.replaceAll('\n', '\\n')]) {
      expect(hostingProblems({ ...valid, NEXT_PUBLIC_SUPABASE_ANON_KEY: key, DATABASE_CA_CERT: certificate, MAIL_SECRET_KEY: 'a'.repeat(32) })).toEqual([]);
    }
    expect(hostingProblems({ ...valid, DATABASE_CA_CERT: pem + '\nprivate-extra-text' }).join(' ')).toContain('DATABASE_CA_CERT');
  });

  it.each([
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://different.supabase.co'],
    ['DATABASE_URL', 'postgres://postgres.different:private@aws-0.pooler.supabase.com/postgres'],
    ['DATABASE_URL_DIRECT', 'postgres://postgres:private@db.different.supabase.co/postgres'],
  ])('rejects a mismatched project in %s without disclosing values', (name, value) => {
    const problems = hostingProblems({ ...valid, [name]: value });
    expect(problems.join(' ')).toContain('different Supabase projects');
    for (const input of Object.values({ ...valid, [name]: value })) {
      expect(problems.join(' ')).not.toContain(input);
    }
  });
});

describe('shared Lightsail service readiness', () => {
  it.each(['READY', 'RUNNING'])('accepts %s immediately', state => {
    expect(serviceReadiness(state)).toBe('ready');
  });
  it.each(['PENDING', 'DEPLOYING', 'UPDATING'])('waits for %s', state => {
    expect(serviceReadiness(state)).toBe('waiting');
  });
  it.each(['DISABLED', 'DELETING', 'FAILED', 'UNKNOWN', ''])('blocks %s', state => {
    expect(serviceReadiness(state)).toBe('blocked');
  });
});


describe('deployment boundary regressions', () => {
  it.each(['host', 'hostaddr', 'port', 'dbname', 'user', 'service'])('rejects connection target query %s on either database URL', name => {
    for (const key of ['DATABASE_URL', 'DATABASE_URL_DIRECT'] as const) {
      expect(hostingProblems({ ...valid, [key]: valid[key] + '?' + name + '=other' }).join(' ')).toContain(key);
    }
  });
  it.each(['https://localhost:3000', 'https://127.0.0.1', 'https://[::1]', 'https://parking.example.com/example/..'])('rejects required site %s', site => {
    expect(hostingProblems({ ...valid, NEXT_PUBLIC_SITE_URL: site }, { siteRequired: true }).join(' ')).toContain('NEXT_PUBLIC_SITE_URL');
  });
});


describe('shared deployment decision', () => {
  const env = { ...Object.fromEntries(runtimeVars.map(name => [name, 'value'])), ...valid,
    MAIL_SECRET_KEY: 'a'.repeat(32), DATABASE_CA_CERT: '',
  };
  it('accepts a complete deployment', () => {
    expect(deploymentProblems(env, undefined)).toEqual([]);
  });
  it.each(runtimeVars.filter(name => !optionalRuntimeVars.includes(name)))('refuses blank required %s', name => {
    expect(deploymentProblems({ ...env, [name]: '   ' }, undefined).join(' ')).toContain(name);
  });
  it('includes the observed backup refusal in the same decision', () => {
    expect(deploymentProblems(env, undefined, [], 'Enable backups.')).toEqual(['Enable backups.']);
  });
});
