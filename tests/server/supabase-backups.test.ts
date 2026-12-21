import { expect, test, vi } from 'vitest';
import { backupProblem } from '../../scripts/supabase-backups';

const token = 'fake-personal-access-token';
const providerText = 'private provider response';
const env = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://example-project.supabase.co',
  SUPABASE_ACCESS_TOKEN: token,
};
const completed = {
  id: 42,
  status: 'COMPLETED',
  is_physical_backup: true,
  inserted_at: '2026-12-20T00:00:00Z',
};
const disabled = { pitr_enabled: false, walg_enabled: false, backups: [] };

function reply(body: unknown) {
  return vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
}

function expectProblem(problem: string | undefined, message: RegExp) {
  expect(problem).toMatch(message);
  expect(problem).not.toContain(token);
  expect(problem).not.toContain(providerText);
}

test('accepts point-in-time recovery and sends the request to the project backup endpoint', async () => {
  const fetchImpl = reply({ ...disabled, pitr_enabled: true, region: 'us-east-1' });
  await expect(backupProblem(env, fetchImpl)).resolves.toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://api.supabase.com/v1/projects/example-project/database/backups', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
});

test('accepts a completed logical backup on an older project without WAL-G', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...disabled, backups: [{ ...completed, is_physical_backup: false }] }));
  await expect(backupProblem(env, fetchImpl)).resolves.toBeUndefined();
});

test('accepts WAL-G with a completed backup, including extra fields and other backup statuses', async () => {
  const fetchImpl = reply({
    ...disabled,
    walg_enabled: true,
    backups: [{ ...completed, status: 'FAILED' }, completed],
    physical_backup_data: {},
  });
  await expect(backupProblem(env, fetchImpl)).resolves.toBeUndefined();
});

test.each([
  ['both disabled', disabled],
  ['WAL-G without backups', { ...disabled, walg_enabled: true }],
  ['WAL-G with only incomplete backups', { ...disabled, walg_enabled: true, backups: [{ ...completed, status: 'PENDING' }] }],
])('refuses going live when %s', async (_name, body) => {
  expectProblem(await backupProblem(env, reply({ ...body, message: providerText })), /enable database backups/i);
});

test.each([undefined, '', '   '])('explains how to obtain a missing token (%s)', async (missingToken) => {
  const fetchImpl = vi.fn<typeof fetch>();
  expectProblem(await backupProblem({ ...env, SUPABASE_ACCESS_TOKEN: missingToken }, fetchImpl), /Account > Access Tokens.*\.env\.local.*SUPABASE_ACCESS_TOKEN/);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([undefined, 'not-a-url', 'https://example-project.supabase.co.example.com'])('rejects an invalid project URL (%s)', async (url) => {
  const fetchImpl = vi.fn<typeof fetch>();
  expectProblem(await backupProblem({ ...env, NEXT_PUBLIC_SUPABASE_URL: url }, fetchImpl), /NEXT_PUBLIC_SUPABASE_URL.*Supabase project URL/);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([401, 403])('reports a rejected token for HTTP %i', async (status) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(providerText + token, { status }));
  expectProblem(await backupProblem(env, fetchImpl), /rejected the access token/i);
});

test('reports a project that cannot be found for the token', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(providerText + token, { status: 404 }));
  expectProblem(await backupProblem(env, fetchImpl), /could not find the project for this token/i);
});

test.each([429, 500])('reports an unavailable backup check for HTTP %i', async (status) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(providerText + token, { status }));
  expectProblem(await backupProblem(env, fetchImpl), /could not check backups/i);
});

test('reports a network error without disclosing its contents', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error(providerText + token));
  expectProblem(await backupProblem(env, fetchImpl), /could not check backups/i);
});

test('reports invalid JSON without disclosing the response', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(providerText + token));
  expectProblem(await backupProblem(env, fetchImpl), /could not check backups/i);
});

test.each([
  { ...disabled, pitr_enabled: 'true' },
  { ...disabled, backups: null },
  { ...disabled, walg_enabled: true, backups: [{ ...completed, status: 42 }] },
])('refuses malformed backup responses', async (body) => {
  expectProblem(await backupProblem(env, reply({ ...body, message: providerText + token })), /could not check backups/i);
});
