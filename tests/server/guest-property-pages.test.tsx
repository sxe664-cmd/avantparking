import { beforeEach, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { lookup, scoped, enter, checkout, redirect } = vi.hoisted(() => ({
  lookup: vi.fn(), scoped: vi.fn(), enter: vi.fn((_id: number, fn: () => Promise<unknown>) => fn()),
  checkout: vi.fn(), redirect: vi.fn((url: string) => { throw new Error(`redirect ${url}`); }),
}));
vi.mock("@/lib/db", () => ({ unscopedQuery: lookup, query: scoped, withProperty: enter, DB_QUERY_BUDGET_MS: 6000 }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("@/lib/server/checkout", () => ({ startCheckout: checkout, expectedReservationErrors: {} }));
vi.mock("@/components/guest/shell", () => ({ GuestShell: ({ children }: { children: import("react").ReactNode }) => <main>{children}</main> }));
import { LegacyAddress } from "@/app/(guest)/legacy-address";
import { registerAction } from "@/app/(guest)/actions";
import { withPermitToken, withPropertySlug } from "@/lib/server/property-scope";
import { createPermitToken, verifyPermitToken } from "@/lib/token";

beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("PERMIT_LINK_SECRET", "test-only-permit-token-secret-of-enough-length"); });

test.each([{ rows: [] }, { rows: [{ id: 1 }, { id: 2 }] }])("the root gives sign directions when there is no unique property", async ({ rows }) => {
  lookup.mockResolvedValue(rows);
  expect(renderToStaticMarkup(await LegacyAddress({}))).toContain("Scan the parking sign at your lot, or ask the front desk.");
  expect(redirect).not.toHaveBeenCalled();
});

test.each(["", "terms", "privacy", "refunds"])("the old address redirects to the single property's %s page", async policy => {
  lookup.mockResolvedValue([{ id: 7 }]);
  scoped.mockResolvedValue([{ slug: "another-hotel", name: "Another Hotel", hasLogo: false }]);
  await expect(LegacyAddress({ policy })).rejects.toThrow(`redirect /another-hotel${policy ? `/${policy}` : ""}`);
});

test.each(["unknown-hotel", "staff", "api", "terms"])("registration refuses the bound slug %s without opening checkout", async slug => {
  lookup.mockResolvedValue([]);
  const form = new FormData();
  for (const [key, value] of Object.entries({ plate: "ABC123", make: "Toyota", email: "guest@example.test", mode: "hourly", quantity: "60", propertyId: "1", property: "sense28" })) form.set(key, value);
  const action = registerAction.bind(null, slug);
  expect(await action({ ok: true }, form)).toMatchObject({ ok: false });
  expect(checkout).not.toHaveBeenCalled();
  expect(enter).not.toHaveBeenCalled();
});

test("a valid slug enters only the property found by that address", async () => {
  lookup.mockResolvedValue([{ id: 2 }]);
  expect(await withPropertySlug("another-hotel", async () => "booked")).toBe("booked");
  expect(lookup).toHaveBeenCalledWith(expect.any(String), ["another-hotel"]);
  expect(enter).toHaveBeenCalledWith(2, expect.any(Function));
});

test("a valid token for a missing permit gets the normal invalid-token result without any property scope", async () => {
  lookup.mockResolvedValue([]);
  const token = createPermitToken("00000000-0000-4000-8000-000000000001");
  expect(verifyPermitToken(token)).toBeTruthy();
  const { getPermitByToken } = await vi.importActual<typeof import("@/lib/server/checkout")>("@/lib/server/checkout");
  expect(await withPermitToken(token, resolved => getPermitByToken(resolved))).toBeNull();
  expect(enter).not.toHaveBeenCalled();
  expect(scoped).not.toHaveBeenCalled();
});
