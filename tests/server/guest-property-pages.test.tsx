import { TERMS_VERSION } from "../../components/guest/quote-confirmation";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { checkout, redirect } = vi.hoisted(() => ({
  checkout: vi.fn(), redirect: vi.fn((url: string) => { throw new Error(`redirect ${url}`); }),
}));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("@/lib/server/checkout", () => ({ startCheckout: checkout, expectedReservationErrors: {} }));
vi.mock("@/components/guest/shell", () => ({ GuestShell: ({ children }: { children: import("react").ReactNode }) => <main>{children}</main> }));
import { LegacyAddress } from "@/app/(guest)/legacy-address";
import { registerAction } from "@/app/(guest)/actions";
import { withPermitToken, withPropertySlug } from "@/lib/server/property-scope";
import { createPermitToken, verifyPermitToken } from "@/lib/token";
import * as database from "@/lib/db";
import * as sqlite from "@/lib/sqlite";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
let enter: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PERMIT_LINK_SECRET", "test-only-permit-token-secret-of-enough-length");
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("INSERT INTO main.properties(id,slug,name,timezone,created_at,logo,logo_type) VALUES (2,'another-hotel','Another Hotel','America/New_York',at(0),$1,'image/webp')", [Buffer.from([1])]);
  sql.query("INSERT INTO main.settings(id,property_id,capacity,hourly_rate_cents,nightly_rate_cents,timezone) VALUES (2,2,1,300,2000,'America/New_York')");
  enter = vi.spyOn(database, "withProperty");
});
afterEach(() => { enter.mockRestore(); sql.close(); db.stop(); });

test("the root says online parking isn't open when no property is live", async () => {
  sql.query("DELETE FROM main.settings");
  expect(renderToStaticMarkup(await LegacyAddress({}))).toContain("Online parking isn’t open yet. Please ask the front desk.");
});

test.each(["", "terms", "privacy", "refunds"])("the root and old %s address list each live property with its logo", async policy => {
  const markup = renderToStaticMarkup(await LegacyAddress({ policy }));
  for (const slug of ["sense28", "another-hotel"]) expect(markup).toContain(`href="/${slug}${policy ? `/${policy}` : ""}"`);
  expect(markup).toContain('src="/another-hotel/logo"');
  expect(markup).not.toContain('src="/sense28/logo"');
  expect(markup).toContain("Sense28");
  expect(redirect).not.toHaveBeenCalled();
});

test.each(["unknown-hotel", "staff", "api", "terms"])("registration refuses the bound slug %s without opening checkout", async slug => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ accepted: "true", termsVersion: TERMS_VERSION, plate: "ABC123", make: "Toyota", email: "guest@example.test", mode: "hourly", quantity: "60", propertyId: "1", property: "sense28" })) form.set(key, value);
  const action = registerAction.bind(null, slug);
  expect(await action({ ok: true }, form)).toMatchObject({ ok: false });
  expect(checkout).not.toHaveBeenCalled();
  expect(enter).not.toHaveBeenCalled();
});

test("a valid slug enters only the property found by that address", async () => {
  expect(await withPropertySlug("another-hotel", async () => "booked")).toBe("booked");
  expect(enter).toHaveBeenCalledWith(2, expect.any(Function));
  expect(enter).toHaveBeenCalledTimes(1);
});

test("a valid token for a missing permit gets the normal invalid-token result without any property scope", async () => {
  const scoped = vi.spyOn(sqlite, "transaction");
  const token = createPermitToken("00000000-0000-4000-8000-000000000001");
  expect(verifyPermitToken(token)).toBeTruthy();
  const { getPermitByToken } = await vi.importActual<typeof import("@/lib/server/checkout")>("@/lib/server/checkout");
  expect(await withPermitToken(token, resolved => getPermitByToken(resolved))).toBeNull();
  expect(enter).not.toHaveBeenCalled();
  expect(scoped).not.toHaveBeenCalled();
  scoped.mockRestore();
});
