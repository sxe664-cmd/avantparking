import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

const { cookieStore, cookieWrites, cookies } = vi.hoisted(() => {
  const cookies = new Map<string, string>();
  const cookieWrites: { name: string; value: string }[] = [];
  const cookieStore = {
    getAll: () => Array.from(cookies, ([name, value]) => ({ name, value })),
    set(name: string, value: string, options?: { maxAge?: number }) {
      cookieWrites.push({ name, value });
      if (options?.maxAge === 0) cookies.delete(name);
      else cookies.set(name, value);
    },
  };
  return { cookieStore, cookieWrites, cookies };
});

vi.mock("next/headers", () => ({ cookies: async () => cookieStore }));

let db: ReturnType<typeof startDatabase>;
let changePassword: typeof import("@/app/staff/(app)/settings/actions").changePassword;
let setPassword: typeof import("@/app/staff/set-password/actions").setPassword;
let SetPasswordPage: typeof import("@/app/staff/set-password/page").default;

const staff = { propertyId: 1, userId: "staff-id", email: "staff@example.test" };
const staffUser = { id: staff.userId, email: staff.email, email_confirmed_at: "2026-01-01" };
const authOrigin = "https://auth.test";

function session(user = staffUser) {
  return {
    access_token: "access-token",
    refresh_token: "refresh-token",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user,
  };
}

function authCookieWrites() {
  return cookieWrites.filter(({ name }) => name.startsWith("sb-"));
}

function authError(code: string, status: number) {
  return Response.json({ error_code: code, msg: "raw provider error" }, { status });
}

function stubAuth({
  user = staffUser,
  expired = false,
  updateError,
  incorrectPassword = false,
}: {
  user?: typeof staffUser;
  expired?: boolean;
  updateError?: string;
  incorrectPassword?: boolean;
} = {}) {
  const requests = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe(authOrigin);
    switch (`${init.method} ${url.pathname}`) {
      case "POST /auth/v1/verify":
        return expired ? authError("otp_expired", 403) : Response.json(session(user));
      case "GET /auth/v1/user":
        return Response.json(user);
      case "PUT /auth/v1/user":
        return updateError ? authError(updateError, 422) : Response.json(user);
      case "POST /auth/v1/token":
        return incorrectPassword ? authError("invalid_credentials", 400) : Response.json(session(user));
      case "POST /auth/v1/logout":
        return new Response(null, { status: 204 });
      default:
        throw new Error(`Unexpected Auth request: ${init.method} ${url.pathname}`);
    }
  });
  vi.stubGlobal("fetch", requests);
  return requests;
}

function passwordForm(overrides: Record<string, string> = {}) {
  const form = new FormData();
  const fields = {
    token_hash: "recovery-token",
    currentPassword: "old-password",
    password: "new-password",
    confirmPassword: "new-password",
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

async function redirectTo(action: Promise<unknown>) {
  try {
    await action;
  } catch (error) {
    if (!isRedirectError(error)) throw error;
    return new URL(getURLFromRedirectError(error), "https://parking.test");
  }
  throw new Error("Expected the action to redirect.");
}

async function renderSetupPage(url: URL) {
  expect(url.pathname).toBe("/staff/set-password");
  return renderToStaticMarkup(await SetPasswordPage({
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
  }));
}

beforeAll(async () => {
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", authOrigin);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-key");
  ({ changePassword } = await import("@/app/staff/(app)/settings/actions"));
  ({ setPassword } = await import("@/app/staff/set-password/actions"));
  ({ default: SetPasswordPage } = await import("@/app/staff/set-password/page"));
});

beforeEach(() => {
  cookies.clear();
  cookieWrites.length = 0;
  db = startDatabase();
  const sql = openSql(db.file);
  sql.query("UPDATE main.properties SET setup_completed_at=at(0) WHERE id=1");
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ($1,$2,1)", [staff.userId, staff.email]);
  sql.close();
});

afterEach(() => { vi.unstubAllGlobals(); db.stop(); });
afterAll(() => vi.unstubAllEnvs());

describe("staff password setup", () => {
  it("verifies the recovery token, changes the password, and sets an auth cookie for staff", async () => {
    const requests = stubAuth();

    const url = await redirectTo(setPassword(passwordForm()));

    expect(url.pathname + url.search).toBe("/staff");
    expect(requests.mock.calls.map(([input, init]) => [new URL(input).pathname, init.method, JSON.parse(String(init.body))]))
      .toEqual([
        ["/auth/v1/verify", "POST", expect.objectContaining({ token_hash: "recovery-token", type: "recovery" })],
        ["/auth/v1/user", "PUT", expect.objectContaining({ password: "new-password" })],
      ]);
    expect(authCookieWrites()).toContainEqual({ name: expect.stringMatching(/^sb-/), value: expect.stringMatching(/.+/) });
  });

  it.each([
    ["short", "short", "Use at least 8 characters for your new password."],
    ["a".repeat(73), "a".repeat(73), "Use 72 characters or fewer for your new password."],
    ["new-password", "different-password", "The new passwords do not match."],
  ])("rejects invalid passwords before consuming the link", async (password, confirmPassword, message) => {
    const requests = stubAuth();
    const url = await redirectTo(setPassword(passwordForm({ password, confirmPassword })));

    expect(url.pathname).toBe("/staff/set-password");
    expect(url.searchParams.get("passwordError")).toBe(message);
    expect(url.searchParams.get("token_hash")).toBe("recovery-token");
    expect(requests).not.toHaveBeenCalled();
  });

  it.each(["", "a".repeat(513)])("refuses a missing or oversized token without verifying it", async (token_hash) => {
    const requests = stubAuth();
    const url = await redirectTo(setPassword(passwordForm({ token_hash })));

    expect(url.pathname + url.search).toBe("/staff/set-password");
    expect(requests).not.toHaveBeenCalled();
  });

  it("shows the expired-link message without writing an auth cookie", async () => {
    const requests = stubAuth({ expired: true });

    const url = await redirectTo(setPassword(passwordForm()));

    expect(await renderSetupPage(url)).toContain("This link has expired or was already used.");
    expect(requests).toHaveBeenCalledExactlyOnceWith(`${authOrigin}/auth/v1/verify`, expect.anything());
    expect(authCookieWrites()).toEqual([]);
  });

  it("refuses a verified account outside the work domain without writing an auth cookie", async () => {
    const requests = stubAuth({ user: { id: "outsider-id", email: "outsider@other.test", email_confirmed_at: "2026-01-01" } });

    const url = await redirectTo(setPassword(passwordForm()));

    expect(await renderSetupPage(url)).toContain("This account is not authorized to access staff parking.");
    expect(requests).toHaveBeenCalledWith(`${authOrigin}/auth/v1/logout?scope=local`, expect.anything());
    expect(authCookieWrites()).toEqual([]);
  });

  it("allows a verified work email without membership to finish signup", async () => {
    stubAuth({ user: { id: "new-user", email: "new@example.test", email_confirmed_at: "2026-01-01" } });
    const url = await redirectTo(setPassword(passwordForm()));
    expect(url.pathname).toBe("/staff");
    expect(authCookieWrites()).toContainEqual({ name: expect.stringMatching(/^sb-/), value: expect.stringMatching(/.+/) });
  });

  it.each([
    ["weak_password", "Choose a stronger password."],
    ["same_password", "Choose a password different from your current password."],
  ])("refuses recovery without writing an auth cookie when Supabase returns %s", async (updateError, message) => {
    stubAuth({ updateError });

    const url = await redirectTo(setPassword(passwordForm()));

    expect(await renderSetupPage(url)).toContain(message);
    expect(authCookieWrites()).toEqual([]);
  });
});

describe("staff password change", () => {
  function signInStaff() {
    cookies.set("sb-auth-auth-token", `base64-${Buffer.from(JSON.stringify(session())).toString("base64url")}`);
  }

  it("requires a staff session before checking a password", async () => {
    const requests = stubAuth();

    const url = await redirectTo(changePassword(null, passwordForm()));

    expect(url.pathname + url.search).toBe("/staff/login");
    expect(requests).not.toHaveBeenCalled();
  });

  it.each([
    ["short", "short", "Use at least 8 characters for your new password."],
    ["new-password", "different-password", "The new passwords do not match."],
  ])("rejects an invalid new password", async (password, confirmPassword, error) => {
    signInStaff();
    const requests = stubAuth();

    await expect(changePassword(null, passwordForm({ password, confirmPassword }))).resolves.toEqual({ ok: false, error });
    expect(requests).toHaveBeenCalledExactlyOnceWith(`${authOrigin}/auth/v1/user`, expect.objectContaining({ method: "GET" }));
  });

  it("refuses an incorrect current password without updating it", async () => {
    signInStaff();
    const requests = stubAuth({ incorrectPassword: true });

    await expect(changePassword(null, passwordForm())).resolves.toEqual({ ok: false, error: "Your current password is not correct." });
    expect(requests.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "POST"]);
  });

  it("changes the password after verifying the signed-in staff member's current password", async () => {
    signInStaff();
    const requests = stubAuth();

    await expect(changePassword(null, passwordForm())).resolves.toEqual({ ok: true });
    const [, signIn, update] = requests.mock.calls;
    expect(signIn[0]).toBe(`${authOrigin}/auth/v1/token?grant_type=password`);
    expect(JSON.parse(String(signIn[1].body))).toMatchObject({ email: staff.email, password: "old-password" });
    expect(update[0]).toBe(`${authOrigin}/auth/v1/user`);
    expect(update[1].method).toBe("PUT");
    expect(JSON.parse(String(update[1].body))).toMatchObject({ password: "new-password" });
  });
});
