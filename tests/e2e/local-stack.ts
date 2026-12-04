import { createServer } from 'node:net';

const defaults = { app: 4310, auth: 4311, stripe: 4312, resend: 4313 } as const;
export const ports = Object.fromEntries(Object.entries(defaults).map(([service, fallback]) => {
  const variable = `LOCAL_${service.toUpperCase()}_PORT`;
  const port = Number(process.env[variable] ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${variable} must be a TCP port (1-65535)`);
  return [service, port];
})) as Record<keyof typeof defaults, number>;
if (new Set(Object.values(ports)).size !== 4) throw new Error('Local stack ports must be distinct');

export const urls = {
  app: `http://localhost:${ports.app}`,
  auth: `http://localhost:${ports.auth}`,
  stripe: `http://localhost:${ports.stripe}`,
  resend: `http://localhost:${ports.resend}`,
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
