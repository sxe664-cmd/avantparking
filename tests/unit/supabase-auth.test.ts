import { expect, test, vi } from 'vitest';
import { configureAuth } from '../../scripts/supabase-auth';

test('setup points Supabase Auth at the shared Brevo sender and the site', async () => {
  const request = vi.fn(async () => new Response('{}', { status: 200 }));
  await configureAuth({
    NEXT_PUBLIC_SUPABASE_URL: 'https://abcd1234.supabase.co', SUPABASE_ACCESS_TOKEN: 'token',
    SMTP_LOGIN: 'login@smtp-brevo.com', SMTP_KEY: 'key', MAIL_FROM: 'parking@example.com',
  }, 'https://park.example.com', request as unknown as typeof fetch);
  const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://api.supabase.com/v1/projects/abcd1234/config/auth');
  expect(init.method).toBe('PATCH');
  expect(JSON.parse(init.body as string)).toMatchObject({
    site_url: 'https://park.example.com', uri_allow_list: 'https://park.example.com/staff/confirm',
    disable_signup: false, hook_before_user_created_enabled: true,
    smtp_user: 'login@smtp-brevo.com', smtp_pass: 'key', smtp_admin_email: 'parking@example.com', rate_limit_email_sent: 30,
  });
  expect(request).toHaveBeenCalledTimes(2);
  const template = JSON.parse((request.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
  expect(template).toEqual({
    mailer_subjects_confirmation: expect.any(String),
    mailer_templates_confirmation_content: expect.stringContaining('/staff/confirm?token_hash={{ .TokenHash }}'),
  });
});

test('setup stops when Supabase refuses the Auth settings', async () => {
  const request = vi.fn(async () => Response.json({ message: 'Missing required permission(s): auth_config_write' }, { status: 403 }));
  await expect(configureAuth({ NEXT_PUBLIC_SUPABASE_URL: 'https://abcd1234.supabase.co' }, 'https://x.test', request as unknown as typeof fetch))
    .rejects.toThrow('HTTP 403: Missing required permission(s): auth_config_write');
});
