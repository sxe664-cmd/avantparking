import { randomUUID } from 'node:crypto';

export const authShapeDirectory = new URL('../tests/contracts/supabase-auth/', import.meta.url);
export const recordAuthShapesCommand =
  'node --require ./scripts/local-runtime.cjs --import tsx scripts/record-provider-shapes.ts';

function stringField(body: unknown, field: string): string {
  const value = body !== null && typeof body === 'object' && Object.hasOwn(body, field)
    ? (body as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string' || !value) throw new Error(`Supabase Auth response needs a string at ${field}.`);
  return value;
}

export function createAuthProbes(origin: string, publicKey: string, secretKey: string) {
  const userId = randomUUID();
  const email = `shape-recorder-${userId}@example.com`;
  const password = `Aa1!${randomUUID()}`;

  async function request(path: string, method: string, body?: object, token?: string, errorCode?: string): Promise<unknown> {
    const admin = path.startsWith('admin/');
    const label = `${method} /auth/v1/${path.startsWith('admin/users/') ? 'admin/users/:id' : path}`;
    let response: Response;
    try {
      const headers = new Headers({ apikey: admin ? secretKey : publicKey });
      if (path !== 'settings') {
        headers.set('Authorization', `Bearer ${admin ? secretKey : token ?? publicKey}`);
      }
      if (!admin && path !== 'settings') headers.set('X-Supabase-Api-Version', '2024-01-01');
      if (body) headers.set('Content-Type', 'application/json');
      response = await fetch(new URL(`/auth/v1/${path}`, origin), {
        method, headers, body: body && JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(`${label} could not reach Supabase Auth.`);
    }
    if (admin && method === 'DELETE' && response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (errorCode ? response.status < 400 || response.status >= 500 : !response.ok) {
      await response.body?.cancel();
      throw new Error(`${label} returned HTTP ${response.status}.`);
    }
    if (response.status === 204) return undefined;
    const payload: unknown = await response.json().catch(() => {
      throw new Error(`${label} returned invalid JSON.`);
    });
    if (errorCode && stringField(payload, 'code') !== errorCode) {
      throw new Error(`${label} did not return the expected Auth error code ${errorCode}.`);
    }
    return payload;
  }

  let creation: Promise<unknown> | undefined;
  function createUser() {
    return creation ??= request('admin/users', 'POST', { id: userId, email, email_confirm: true, password }).then(user => {
      if (stringField(user, 'id') !== userId || stringField(user, 'email') !== email) {
        throw new Error('POST /auth/v1/admin/users did not identify the disposable Auth user.');
      }
      return user;
    });
  }

  let link: Promise<unknown> | undefined;
  const generateLink = () => link ??= createUser().then(() =>
    request('admin/generate_link', 'POST', { type: 'recovery', email }));
  let login: Promise<unknown> | undefined;
  const signIn = () => login ??= createUser().then(() =>
    request('token?grant_type=password', 'POST', { email, password }));
  let refresh: Promise<unknown> | undefined;
  const refreshSession = () => refresh ??= signIn().then(session =>
    request('token?grant_type=refresh_token', 'POST', { refresh_token: stringField(session, 'refresh_token') }));
  const accessToken = async () => stringField(await signIn(), 'access_token');
  const newPassword = `Aa1!${randomUUID()}`;
  const putPassword = async (password: string, errorCode?: string) =>
    request('user', 'PUT', { password }, await accessToken(), errorCode);
  let update: Promise<unknown> | undefined;
  const updatePassword = () => update ??= putPassword(newPassword);
  const verify = async (errorCode?: string) => request('verify', 'POST', {
    type: 'recovery', token_hash: stringField(await generateLink(), 'hashed_token'),
  }, undefined, errorCode);
  let recovery: Promise<unknown> | undefined;
  const verifyRecovery = () => recovery ??= verify();

  return {
    responses: {
      'admin-users': createUser,
      'admin-generate-link': generateLink,
      'token-password': signIn,
      'token-refresh': refreshSession,
      'verify-recovery': verifyRecovery,
      'verify-recovery-expired': async () => {
        await verifyRecovery();
        return verify('otp_expired');
      },
      'user-get': async () => request('user', 'GET', undefined, await accessToken()),
      'user-put': updatePassword,
      'user-put-same-password': async () => {
        await updatePassword();
        return putPassword(newPassword, 'same_password');
      },
      'user-put-weak-password': () => putPassword('a', 'weak_password'),
      'logout': async () => request('logout?scope=local', 'POST', undefined,
        stringField(await refreshSession(), 'access_token')),
      'settings': () => request('settings', 'GET'),
      'jwks': () => request('.well-known/jwks.json', 'GET'),
    },
    async removeUser() {
      if (creation) await request(`admin/users/${userId}`, 'DELETE');
    },
  };
}
