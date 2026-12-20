import { expect, test } from 'vitest';
import { parseProperty } from '../../scripts/add-property';
import { staffEmailDomain } from '../../lib/server/staff-email-domain';

test('property arguments accept a lowercase slug, nonempty name and IANA timezone', () => {
  expect(parseProperty(['desert-villa-2', 'Desert Villa', 'America/Phoenix'])).toEqual({ slug: 'desert-villa-2', name: 'Desert Villa', timezone: 'America/Phoenix' });
  for (const slug of ['API', 'two--words', '-hotel', 'staff', 'api', 'p']) {
    expect(() => parseProperty([slug, 'Hotel', 'UTC'])).toThrow();
  }
  expect(() => parseProperty(['hotel', '', 'UTC'])).toThrow();
  expect(() => parseProperty(['hotel', 'Hotel', 'Mars/Olympus'])).toThrow();
});

test('staff domain is optional, case insensitive and must be a bare domain', () => {
  expect(staffEmailDomain(undefined)).toBeNull();
  expect(staffEmailDomain('')).toBeNull();
  expect(staffEmailDomain('AVANTSTAY.COM')).toBe('avantstay.com');
  for (const value of ['@avantstay.com', 'https://avantstay.com', 'avantstay.com/path', 'avantstay..com', '*.avantstay.com', 'avantstay.com:443']) {
    expect(() => staffEmailDomain(value)).toThrow('STAFF_EMAIL_DOMAIN');
  }
});
