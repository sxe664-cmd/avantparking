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
