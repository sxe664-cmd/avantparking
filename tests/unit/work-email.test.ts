import { afterEach, expect, test, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({}));
vi.mock('@/lib/supabase/server', () => ({}));
vi.mock('@/app/staff/setup/state', () => ({}));
afterEach(() => { vi.unstubAllEnvs(); });

test('the app accepts the work domain and exactly the allowed addresses, and nothing else', async () => {
  const { workEmailError } = await import('@/lib/server/auth');
  vi.stubEnv('STAFF_EMAIL_DOMAIN', 'avantstay.com');
  vi.stubEnv('STAFF_EMAIL_ALLOW', 'tester@example.com');
  expect(workEmailError('staff@avantstay.com')).toBeNull();
  expect(workEmailError('Tester@Example.com')).toBeNull();
  expect(workEmailError('other@example.com')).toBe('Use your @avantstay.com work email.');
  vi.stubEnv('STAFF_EMAIL_ALLOW', '');
  expect(workEmailError('tester@example.com')).toBe('Use your @avantstay.com work email.');
});
