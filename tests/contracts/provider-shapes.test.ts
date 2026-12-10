import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createFakeAuthServer } from '../../scripts/local-stack';
import { responseShape } from '../../scripts/provider-shape';
import { authShapeDirectory, createAuthProbes, recordAuthShapesCommand } from '../../scripts/supabase-auth-probes';

const requiredSessionPaths = ['access_token', 'refresh_token', 'expires_in', 'user.id'];
const requiredErrorPaths = ['code', 'message'];
const requiredPaths = {
  'admin-users': ['id', 'email'],
  'admin-generate-link': ['hashed_token'],
  'token-password': requiredSessionPaths,
  'token-refresh': requiredSessionPaths,
  'verify-recovery': requiredSessionPaths,
  'verify-recovery-expired': requiredErrorPaths,
  'user-get': ['id'],
  'user-put': [],
  'user-put-same-password': requiredErrorPaths,
  'user-put-weak-password': [...requiredErrorPaths, 'weak_password.reasons[]'],
  'logout': [],
  'settings': [],
  'jwks': ['keys'],
} satisfies Record<keyof ReturnType<typeof createAuthProbes>['responses'], string[]>;

const server = createFakeAuthServer();
let probes: ReturnType<typeof createAuthProbes>;

beforeAll(async () => {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake Auth did not bind a TCP port.');
  probes = createAuthProbes(`http://127.0.0.1:${address.port}`, 'fake-public-key', 'fake-admin-key');
});

afterAll(async () => {
  if (!server.listening) return;
  try {
    await probes?.removeUser();
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

function parseShape(lines: string[]) {
  return new Map(lines.filter(line => line && !line.startsWith('#')).map(line => {
    const separator = line.lastIndexOf(': ');
    if (separator < 1) throw new Error('Expected a path: type line in the response shape.');
    return [line.slice(0, separator), line.slice(separator + 2)];
  }));
}

for (const endpoint of Object.keys(requiredPaths) as (keyof typeof requiredPaths)[]) {
  it(`matches the recorded Supabase Auth shape for ${endpoint}`, async () => {
    const file = `${endpoint}.shape.txt`;
    const fixture = await readFile(new URL(file, authShapeDirectory), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`Supabase Auth ${endpoint}: missing tests/contracts/supabase-auth/${file}. Record it with:\n${recordAuthShapesCommand}`);
    });
    const real = parseShape(fixture.trim().split(/\r?\n/));
    const instruction = `Supabase Auth ${endpoint}: update the fake in scripts/local-stack.ts to match the real response recorded by scripts/record-provider-shapes.ts`;
    const response = await probes.responses[endpoint]().catch((error: Error) => {
      throw new Error(`${instruction}\n${error.message}`);
    });
    const fake = parseShape(responseShape(response));
    const differences: string[] = [];

    for (const path of ['$', ...requiredPaths[endpoint]]) {
      if (!real.has(path)) differences.push(`Real fixture is missing required path ${path}. Re-record it with: ${recordAuthShapesCommand}`);
      if (!fake.has(path)) differences.push(`Missing from fake: ${path}: ${real.get(path) ?? '(required)'}`);
    }
    for (const [path, actual] of fake) {
      const expected = real.get(path);
      if (!expected?.split('|').includes(actual)) {
        differences.push(`Fake: ${path}: ${actual}. Real: ${expected === undefined ? '(absent)' : `${path}: ${expected}`}`);
      }
    }

    expect(differences, `${instruction}\n${differences.join('\n')}`).toEqual([]);
  });
}

it('lists types, nullable alternatives and only the first array element', () => {
  expect(responseShape(
    { identities: [{ id: 'discarded' }, { ignored: 123 }], confirmed_at: null },
    { identities: [], confirmed_at: 'discarded' },
  )).toEqual(['$: object', 'confirmed_at: string|null', 'identities: array', 'identities[].id: string', 'identities[]: object']);
});
