import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { overrides, runtimeVars } from '../../scripts/hosting';

// Deploy sets these itself; the rest of what the app reads must be in runtimeVars or it never reaches the container.
const setByDeploy = ['NODE_ENV', 'APP_RELEASE'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test('every setting the app reads at runtime is sent to the container', () => {
  const read = new Set(['app', 'lib', 'components'].flatMap(sources).flatMap(file =>
    [...readFileSync(file, 'utf8').matchAll(/process\.env(?:\.([A-Z0-9_]+)|\[["']([A-Z0-9_]+)["']\])/g)].map(match => match[1] ?? match[2])));
  const known = new Set<string>([...runtimeVars, ...setByDeploy, ...overrides]);
  expect([...read].filter(name => !known.has(name)).sort()).toEqual([]);
  expect(read.has('SLACK_ALERT_WEBHOOK_URL')).toBe(true);
});
