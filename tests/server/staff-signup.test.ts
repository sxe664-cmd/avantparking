import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";

const { writes } = vi.hoisted(() => ({ writes: [] as string[] }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], set: (name: string) => writes.push(name) }),
}));
vi.mock("@/lib/db", () => ({ query: vi.fn(), unscopedQuery: vi.fn(), withProperty: vi.fn() }));

let signUp: typeof import("@/app/staff/signup/actions").signUp;
let confirm: typeof import("@/app/staff/confirm/route").GET;
beforeAll(async () => {
  vi.stubEnv("STAFF_EMAIL_DOMAIN", "example.test");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://auth.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-key");
  ({ signUp } = await import("@/app/staff/signup/actions"));
  ({ GET: confirm } = await import("@/app/staff/confirm/route"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  writes.length = 0;
});
afterAll(() => vi.unstubAllEnvs());
const user = {
  id: "new-user",
  email: "staff@example.test",
  email_confirmed_at: "2026-01-01",
  identities: [{ id: "identity" }],
};
function form(email = user.email, password = "password") {
  const result = new FormData();
  result.set("name", "Staff Name");
  result.set("email", email);
  result.set("password", password);
  return result;
}
const state = { name: "", email: "", error: "" };

describe("staff signup", () => {
  it.each([
    ["staff@notexample.test", "password", "Use your @example.test work email."],
    ["staff@example.test", "short", "Use at least 8 characters."],
  ])("validates signup before reaching Auth", async (email, password, error) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(signUp(state, form(email, password))).resolves.toMatchObject({ error });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requests a confirmation email and does not write a session cookie", async () => {
    const fetch = vi.fn(async () => Response.json({ ...user, email_confirmed_at: null }));
    vi.stubGlobal("fetch", fetch);
    try {
      await signUp(state, form());
      throw new Error("Expected redirect");
    } catch (error) {
      expect(isRedirectError(error)).toBe(true);
      if (isRedirectError(error)) expect(getURLFromRedirectError(error)).toContain("/staff/signup/check-email?");
    }
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/auth/v1/signup"), expect.anything());
    expect(writes.filter(name => name.startsWith("sb-"))).toEqual([]);
  });

  it("reports an existing account when Supabase hides its existence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...user, identities: [] })));
    await expect(signUp(state, form())).resolves.toMatchObject({
      error: "That email already has an account. Sign in instead.",
    });
  });

  it.each([
    ["staff@example.test", "/staff/setup", true],
    ["staff@other.test", "/staff/login?reason=unauthorized", false],
  ])("publishes a confirmation session only for a verified work email", async (email, path, saved) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new URL(url).pathname.endsWith("/logout")
      ? new Response(null, { status: 204 })
      : Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600, user: { ...user, email } })));
    // Lightsail hands the app its internal host name; the browser must still land on the public site.
    const response = await confirm(new Request("https://ip-172-26-24-25.us-east-2.compute.internal:3000/staff/confirm?token_hash=verified"));
    expect(response.headers.get("location")).toBe(path);
    expect(writes.some(name => name.startsWith("sb-"))).toBe(saved);
  });
});
