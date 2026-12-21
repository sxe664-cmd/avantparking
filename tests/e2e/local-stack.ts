import { createServer } from 'node:net';

const defaults = { app: 4310, auth: 4311, stripe: 4312, smtp: 4313 } as const;
export const ports = Object.fromEntries(Object.entries(defaults).map(([service, fallback]) => {
  const variable = `LOCAL_${service.toUpperCase()}_PORT`;
  const port = Number(process.env[variable] ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${variable} must be a TCP port (1-65535)`);
  return [service, port];
})) as Record<keyof typeof defaults, number>;
if (new Set(Object.values(ports)).size !== 4) throw new Error('Local stack ports must be distinct');

// The one fake Brevo account. The fake mail server, the browser test and the unit tests all read it from here.
export const fakeMail = {
  login: 'synthetic-login@smtp-brevo.example',
  key: 'xsmtpsib-fake-test-key-0123456789abcdef-0123456789abcdef-0123456789abcdef',
  address: 'parking.sender@example.com',
} as const;

// Test-only payment keys and the secret that encrypts them. Property 1 gets its key through the same setup step production uses.
export const fakeStripe = {
  accountSecret: 'local-fake-account-secret-0123456789abcdef',
  restrictedKey: 'sk_test_local_fake_restricted',
  keys: { 1: 'sk_test_local_fake', 2: 'sk_test_local_fake_two' },
} as const;

export const recoveryStaffEmail = 'password-staff@avantstay.com';

export const urls = {
  app: `http://localhost:${ports.app}`,
  auth: `http://localhost:${ports.auth}`,
  stripe: `http://localhost:${ports.stripe}`,
  smtp: `smtp://127.0.0.1:${ports.smtp}`,
};

export async function assertPortsAvailable(checkPorts: readonly number[]) {
  for (const port of checkPorts) {
    for (const host of ['127.0.0.1', '::1']) {
      await new Promise<void>((resolve, reject) => {
        const probe = createServer();
        probe.once('error', error => reject(new Error(`Local stack cannot bind ${host}:${port}: ${error.message}`)));
        probe.listen({ port, host, ipv6Only: host === '::1', exclusive: true }, () => {
          probe.close(error => error ? reject(error) : resolve());
        });
      });
    }
  }
}

// One fake incoming webhook, shared by fault-injection tests.
export async function startFakeSlack() {
  const { createServer: httpServer } = await import("node:http");
  const messages: { text: string }[] = [];
  const state = { status: 200, hang: false };
  const server = httpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    messages.push(JSON.parse(body));
    if (state.hang) return;
    response.writeHead(state.status).end("ok");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Slack fake did not bind");
  return { messages, state, url: `http://127.0.0.1:${address.port}/slack`,
    stop: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(error => error ? reject(error) : resolve());
    }) };
}
