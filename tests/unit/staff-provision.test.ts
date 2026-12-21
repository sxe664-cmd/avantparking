import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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


test('logo files use magic bytes rather than extensions and enforce the size limit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'property-logo-'));
  const file = join(directory, 'logo.txt');
  const parse = () => parseProperty(['logo-hotel', 'Logo Hotel', 'UTC', '--logo', file]);
  try {
    for (const [bytes, type] of [
      [Buffer.from([137,80,78,71,13,10,26,10]), 'image/png'],
      [Buffer.from([255,216,255,224]), 'image/jpeg'],
      [Buffer.from('RIFF1234WEBP'), 'image/webp'],
    ] as const) {
      writeFileSync(file, bytes);
      expect(parse().logo).toEqual({ bytes, type });
    }
    // RIFF and WEBP with the high bit set on every byte: a text decode would read them as RIFF/WEBP.
    writeFileSync(file, Buffer.from('d2c9c6c631323334d7c5c2d0', 'hex'));
    expect(parse).toThrow('PNG, JPEG or WebP');
    writeFileSync(file, '<svg/>');
    expect(parse).toThrow('PNG, JPEG or WebP');
    writeFileSync(file, Buffer.from([137,80,78]));
    expect(parse).toThrow('PNG, JPEG or WebP');
    const maximum = Buffer.alloc(262144);
    Buffer.from([137,80,78,71,13,10,26,10]).copy(maximum);
    writeFileSync(file, maximum);
    expect(parse().logo?.bytes.length).toBe(262144);
    writeFileSync(file, Buffer.concat([maximum, Buffer.from([0])]));
    expect(parse).toThrow('256 KB');
    expect(() => parseProperty(['hotel', 'Hotel', 'UTC', '--wrong', file])).toThrow('Usage');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
