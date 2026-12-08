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

test.each(["sk_test_", "rk_test_", "sk_live_", "rk_live_"])("uses Stripe's API with a %s key", async (prefix) => {
  const key = `${prefix}synthetic`;
  vi.stubEnv("STRIPE_SECRET_KEY", key);
  vi.stubEnv("STRIPE_API_BASE", "");
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example" }));
  vi.stubGlobal("fetch", fetchStripe);
  const { getStripe } = await import("../../lib/server/stripe");

  await getStripe().checkout.sessions.retrieve("cs_example");
  expect(fetchStripe).toHaveBeenCalledOnce();
  const [[url, request]] = fetchStripe.mock.calls;
  expect(url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_example");
  expect(new Headers(request?.headers).get("authorization")).toBe(`Bearer ${key}`);
});

test.each(["pk_live_synthetic", "pk_test_synthetic", "other", "", undefined])(
  "rejects a Stripe key configured as %s with and without a cached client",
  async (key) => {
    const { getStripe } = await import("../../lib/server/stripe");
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(getStripe).toThrow(expect.objectContaining({ code: "configuration_error" }));

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_synthetic");
    getStripe();

    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(getStripe).toThrow(expect.objectContaining({ code: "configuration_error" }));
  },
);

test.each(["sk_live_synthetic", "rk_live_synthetic"])("never sends %s to an API override", async (key) => {
  vi.stubEnv("STRIPE_SECRET_KEY", key);
  vi.stubEnv("STRIPE_API_BASE", "");
  const fetchStripe = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchStripe);
  const { getStripe } = await import("../../lib/server/stripe");
  getStripe();

  for (const base of ["http://127.0.0.1:4321/v1", "https://api.stripe.com", "invalid", " "]) {
    vi.stubEnv("STRIPE_API_BASE", base);
    expect(getStripe).toThrow(expect.objectContaining({ code: "configuration_error" }));
  }
  vi.resetModules();
  const fresh = await import("../../lib/server/stripe");
  expect(fresh.getStripe).toThrow(expect.objectContaining({ code: "configuration_error" }));
  expect(fetchStripe).not.toHaveBeenCalled();
});

test("uses the current secret key after key changes", async () => {
  vi.stubEnv("STRIPE_API_BASE", "");
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example" }));
  vi.stubGlobal("fetch", fetchStripe);
  const { getStripe } = await import("../../lib/server/stripe");

  for (const key of ["sk_test_first", "sk_test_second", "rk_test_synthetic", "sk_live_synthetic", "rk_live_synthetic"]) {
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    await getStripe().checkout.sessions.retrieve("cs_example");
    const [url, request] = fetchStripe.mock.calls.at(-1)!;
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_example");
    expect(new Headers(request?.headers).get("authorization")).toBe(`Bearer ${key}`);
  }
  expect(fetchStripe).toHaveBeenCalledTimes(5);
});
