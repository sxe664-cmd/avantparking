type Env = Readonly<Record<string, string | undefined>>;

/** Supabase Auth settings the app depends on. Staff emails go out through the same Brevo account as guest emails. */
export function authConfig(env: Env, site: string) {
  return {
    site_url: site,
    uri_allow_list: `${site}/staff/confirm`,
    disable_signup: false,
    mailer_autoconfirm: false,
    hook_before_user_created_enabled: true,
    hook_before_user_created_uri: 'pg-functions://postgres/public/hook_staff_signup',
    smtp_host: 'smtp-relay.brevo.com',
    smtp_port: '587',
    smtp_user: env.SMTP_LOGIN,
    smtp_pass: env.SMTP_KEY,
    smtp_admin_email: env.MAIL_FROM,
    smtp_sender_name: 'Avant Parking',
    // Supabase keeps 2 emails an hour until told otherwise, which a few staff sign-ups use up.
    rate_limit_email_sent: 30,
  };
}

/** Sent after the SMTP settings: Supabase refuses template changes while it still uses its default sender. */
export function confirmationEmail() {
  return {
    mailer_subjects_confirmation: 'Confirm your Avant Parking account',
    mailer_templates_confirmation_content:
      '<p>Confirm your email to finish setting up Avant Parking.</p><p><a href="{{ .SiteURL }}/staff/confirm?token_hash={{ .TokenHash }}">Confirm your email</a></p>',
  };
}

export async function configureAuth(env: Env, site: string, request: typeof fetch): Promise<void> {
  const ref = new URL(env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0];
  for (const body of [authConfig(env, site), confirmationEmail()]) {
    const response = await request(`https://api.supabase.com/v1/projects/${ref}/config/auth`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const reason = await response.json().then((body: { message?: string }) => body.message, () => undefined);
      throw new Error(`Supabase did not accept the Auth settings (HTTP ${response.status}${reason ? `: ${reason}` : ''}). Check that SUPABASE_ACCESS_TOKEN can write Auth settings.`);
    }
  }
}
