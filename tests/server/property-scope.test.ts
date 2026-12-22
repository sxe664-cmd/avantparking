import { afterEach, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

test("a failure reported after its property's scope ends still names that property", async () => {
  const { withProperty, currentPropertyId } = await import("../../lib/db");
  const failure = await withProperty(2, async () => { throw new Error("Stripe failed"); }).catch((error: unknown) => error);
  expect(currentPropertyId()).toBeUndefined();
  expect(currentPropertyId(failure)).toBe(2);
  // The innermost scope wins when an error passes through two.
  const nested = await withProperty(3, () => withProperty(4, async () => { throw new Error("inner"); })).catch((error: unknown) => error);
  expect(currentPropertyId(nested)).toBe(4);
  // A function that throws before returning a promise is still attributed.
  const early = await withProperty(5, (() => { throw new Error("sync"); }) as () => Promise<never>).catch((error: unknown) => error);
  expect(currentPropertyId(early)).toBe(5);
});

test("a forged permit link is answered without touching the database", async () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("PERMIT_LINK_SECRET", "test-only-permit-token-secret-of-enough-length");
  const { withPermitToken } = await import("../../lib/server/property-scope");
  await expect(withPermitToken("not-a-real-token", async () => "not found")).resolves.toBe("not found");
});
