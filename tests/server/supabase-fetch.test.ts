import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

let proxy: typeof import("@/proxy").proxy;
let signIn: typeof import("@/app/staff/login/actions").signIn;

vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [] }) }));

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://auth.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-key");
  ({ proxy } = await import("@/proxy"));
  ({ signIn } = await import("@/app/staff/login/actions"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterAll(() => vi.unstubAllEnvs());

const cookieName = "sb-auth-auth-token";

function expiredSessionRequest() {
  const session = JSON.stringify({
    access_token: "expired-access-token",
    refresh_token: "refresh-token",
    expires_at: 1,
  });
  const request = new NextRequest("https://parking.test/staff");
  request.cookies.set(cookieName, `base64-${Buffer.from(session).toString("base64url")}`);
  return request;
}

function stubAuthResponse(status: number, errorCode: string) {
  const fetch = vi.fn(async () => Response.json({ error_code: errorCode }, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it.each([507, 429, 408])("keeps the session cookie when refresh returns HTTP %s", async (status) => {
  vi.useFakeTimers();
  const fetch = stubAuthResponse(status, "temporary_failure");
  const pending = proxy(expiredSessionRequest());
  await vi.runAllTimersAsync();
  const response = await pending;

  expect(fetch).toHaveBeenCalledWith("https://auth.test/auth/v1/token?grant_type=refresh_token", expect.anything());
  expect(response.cookies.get(cookieName)).toBeUndefined();
  expect(response.headers.get("location")).toBeNull();
});

it("clears the session cookie and redirects when the refresh token is invalid", async () => {
  const fetch = stubAuthResponse(400, "refresh_token_not_found");
  const response = await proxy(expiredSessionRequest());

  expect(fetch).toHaveBeenCalledWith("https://auth.test/auth/v1/token?grant_type=refresh_token", expect.anything());
  expect(response.cookies.get(cookieName)).toMatchObject({ value: "", maxAge: 0 });
  expect(response.headers.get("location")).toBe("https://parking.test/staff/login");
});

it.each([
  [429, "over_request_rate_limit", "Sign-in is temporarily unavailable. Try again shortly."],
  [507, "temporary_failure", "Sign-in is temporarily unavailable. Try again shortly."],
  [400, "invalid_credentials", "That email and password did not match."],
] as const)("shows a plain-English login message for HTTP %s", async (status, code, error) => {
  const fetch = stubAuthResponse(status, code);
  const email = "staff@example.test";
  const form = new FormData();
  form.set("email", email);
  form.set("password", "test-password");

  await expect(signIn({ email: "", error: "" }, form)).resolves.toEqual({ email, error });
  expect(fetch).toHaveBeenCalledWith("https://auth.test/auth/v1/token?grant_type=password", expect.anything());
});
