import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { isPropertySlug, RESERVED_SLUGS } from '../../lib/property-slug';

test.each(['sense28', 'a', 'hotel-2', 'a'.repeat(63)])('accepts %s', slug => {
  expect(isPropertySlug(slug)).toBe(true);
});
test.each([...RESERVED_SLUGS, '', 'A', '-a', 'a-', 'a--b', 'a_b', 'a/b', 'a b', 'a'.repeat(64)])('refuses %s', slug => {
  expect(isPropertySlug(slug)).toBe(false);
});

test('every static top-level route and served metadata file reserves its address', () => {
  const segments: string[] = [];
  function scan(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('(')) scan(join(directory, entry.name));
        // Any other dynamic segment would take over property addresses, so it fails here too.
        else if (entry.name !== '[property]') segments.push(entry.name);
      } else if (/^(?:favicon\.ico|robots\.(?:txt|tsx?|js)|sitemap\.(?:xml|tsx?|js)|(?:icon|apple-icon|opengraph-image|twitter-image)(?:\d+)?\.(?:png|jpg|jpeg|gif|svg|tsx?|js)|manifest\.(?:json|webmanifest|tsx?|js))$/.test(entry.name)) {
        const endpoint = entry.name.replace(/\.(?:tsx?|js)$/, '');
        segments.push(endpoint === 'robots' ? 'robots.txt' : endpoint === 'sitemap' ? 'sitemap.xml' : endpoint);
      }
    }
  }
  scan('app');
  // Next serves every file and folder in public/ at the top level.
  if (existsSync('public')) segments.push(...readdirSync('public'));
  expect(segments.length).toBeGreaterThan(0);
  for (const segment of segments) expect(RESERVED_SLUGS, segment).toContain(segment);
});
