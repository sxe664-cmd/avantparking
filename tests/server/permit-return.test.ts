import { beforeEach, expect, it, vi } from "vitest";
import PermitPage from "@/app/(guest)/p/[token]/page";
import { getPermitByToken, settleCheckoutSession } from "@/lib/server/checkout";

vi.mock("@/lib/server/property-scope", () => ({ withPropertySlug: (_slug: string, fn: () => Promise<unknown>) => fn(), withPermitToken: (token: string, fn: (token: string) => Promise<unknown>) => fn(token), propertyBrand: async () => ({ slug: "sense28", name: "Sense28", hasLogo: false }) }));
vi.mock("@/lib/server/checkout", () => ({ getPermitByToken: vi.fn(), settleCheckoutSession: vi.fn() }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => null }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not found"); } }));

const permit = { orders: [{ stripeSessionId: "cs_owned", status: "pending" }] } as Awaited<ReturnType<typeof getPermitByToken>>;
const page = (sessionId: string) => PermitPage({
  params: Promise.resolve({ token: "permit-token" }),
  searchParams: Promise.resolve({ session_id: sessionId }),
});

beforeEach(() => vi.resetAllMocks());

it("rejects an invalid permit link before attempting to settle checkout", async () => {
  vi.mocked(getPermitByToken).mockResolvedValue(null);
  await expect(page("cs_owned")).rejects.toThrow("not found");
  expect(settleCheckoutSession).not.toHaveBeenCalled();
});

it("settles only sessions recorded on the permit", async () => {
  vi.mocked(getPermitByToken).mockResolvedValue(permit);
  vi.mocked(settleCheckoutSession).mockResolvedValue("activated");
  await page("cs_other");
  expect(settleCheckoutSession).not.toHaveBeenCalled();
  await page("cs_owned");
  expect(settleCheckoutSession).toHaveBeenCalledExactlyOnceWith("cs_owned");
});

it.each(["paid", "refund_due"])("does not settle again once the order is recorded as %s", async (status) => {
  vi.mocked(getPermitByToken).mockResolvedValue({ orders: [{ stripeSessionId: "cs_owned", status }] } as Awaited<ReturnType<typeof getPermitByToken>>);
  await page("cs_owned");
  expect(settleCheckoutSession).not.toHaveBeenCalled();
});

it("does not ask Stripe again about a checkout already known to be closed", async () => {
  vi.mocked(getPermitByToken).mockResolvedValue({ orders: [{ stripeSessionId: "cs_owned", status: "void", stripeSessionClosedAt: "2026-12-08T10:00:00Z" }] } as Awaited<ReturnType<typeof getPermitByToken>>);
  await page("cs_owned");
  expect(settleCheckoutSession).not.toHaveBeenCalled();
});
