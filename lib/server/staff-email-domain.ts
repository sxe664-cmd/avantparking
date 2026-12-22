/** Validates the shared Auth policy and runtime configuration. Blank means unrestricted. */
export function staffEmailDomain(value: string | undefined): string | null {
  const domain = value?.trim().toLowerCase();
  if (!domain) return null;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (domain.length > 253 || !domain.includes('.') || !domain.split('.').every(part => label.test(part))) {
    throw new Error('STAFF_EMAIL_DOMAIN must be a bare domain, such as avantstay.com.');
  }
  return domain;
}

/** Exact addresses allowed in addition to the domain, such as one tester's own inbox on a test site. Blank means none. */
export function staffEmailAllow(value: string | undefined): string[] {
  const emails = (value ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);
  for (const email of emails) {
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) throw new Error('STAFF_EMAIL_ALLOW must be email addresses separated by commas.');
  }
  return emails;
}
