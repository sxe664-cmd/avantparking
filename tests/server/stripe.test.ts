import { afterEach, beforeEach, expect, test, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(["sk_test_", "rk_test_"])("uses the API base override with a %s key", async (prefix) => {
  const key = `${prefix}synthetic`;
  vi.stubEnv("STRIPE_SECRET_KEY", key);
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_test_example" }));
  vi.stubGlobal("fetch", fetchStripe);
  const { getStripe } = await import("../../lib/server/stripe");

  await expect(getStripe().checkout.sessions.retrieve("cs_test_example")).resolves.toMatchObject({ id: "cs_test_example" });
  expect(fetchStripe).toHaveBeenCalledOnce();
  const [[url, request]] = fetchStripe.mock.calls;
  expect(url).toBe("http://127.0.0.1:4321/v1/checkout/sessions/cs_test_example");
  expect(new Headers(request?.headers).get("authorization")).toBe(`Bearer ${key}`);
});

test.each(["sk_live_synthetic", "rk_live_synthetic", "pk_live_synthetic", "pk_test_synthetic", undefined])(
  "rejects a Stripe key configured as %s before reusing a cached client",
  async (key) => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_synthetic");
    const { getStripe } = await import("../../lib/server/stripe");
    getStripe();

    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(getStripe).toThrow(expect.objectContaining({ code: "configuration_error" }));
  },
);
