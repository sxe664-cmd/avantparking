// Run with node --require ./scripts/local-runtime.cjs --import tsx tests/e2e/local-stack.check.ts.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { assertPortsAvailable, ports, urls } from './local-stack';

assert.equal(new Set(Object.values(ports)).size, 4);
assert.equal(new URL(urls.app).port, String(ports.app));
for (const host of ['127.0.0.1', '::1']) {
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen({ port: 0, host, ipv6Only: host === '::1' }, resolve);
  });
  const address = occupied.address();
  assert(address && typeof address !== 'string');
  const port = address.port;
  try {
    await assert.rejects(assertPortsAvailable([port]), /Local stack cannot bind/);
    assert(occupied.listening, 'Port checks must leave the existing server running');
  } finally {
    await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
  }
  await assertPortsAvailable([port]);
}
console.log('PASS: occupied IPv4/IPv6 ports rejected, existing listeners preserved, free ports accepted.');
