vi.mock("@/app/staff/setup/state", () => ({ setupDestination: async () => "/staff/setup" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn() }) }));
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({
  requireVerifiedStaffUser: vi.fn(async () => ({ id: "user" })), findStaff: vi.fn(), hasParkingSettings: vi.fn<(id: number) => Promise<boolean>>().mockResolvedValue(false),
  setupProperty: vi.fn(), listSetupProperties: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/app/staff/setup/actions", () => ({ joinProperty: vi.fn(), saveLot: vi.fn(), saveLotDraft: vi.fn() }));
vi.mock("@/components/staff/auth-forms", () => ({ SignOutButton: () => null }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));
import SetupPage from "@/app/staff/setup/page";

const hotel = { id: 2, name: "Hotel & Spa", slug: "hotel", timezone: "America/New_York", hasLogo: true };
const plain = { id: 3, name: "Plain Inn", slug: "plain-inn", timezone: "UTC", hasLogo: false };
beforeEach(() => vi.clearAllMocks());

test("the property picker shows each property's logo beside its name", async () => {
  auth.findStaff.mockResolvedValue(undefined);
  auth.listSetupProperties.mockResolvedValue([hotel, plain]);
  const markup = renderToStaticMarkup(await SetupPage());
  expect(markup).toContain('src="/hotel/logo"');
  // Once in the header before a property is chosen, once for Plain Inn, which has no logo.
  expect(markup.match(/avantstay-logo/g)).toHaveLength(2);
  expect(markup).toContain('alt="AvantStay"');
  expect(markup).toContain("Plain Inn");
});

test("after picking, the setup header shows the chosen property's logo, which already carries its name", async () => {
  auth.findStaff.mockResolvedValue({ userId: "user", propertyId: hotel.id });
  auth.setupProperty.mockResolvedValue(hotel);
  const markup = renderToStaticMarkup(await SetupPage());
  expect(markup).toContain('src="/hotel/logo"');
  expect(markup).toContain('alt="Hotel &amp; Spa"');
  expect(markup).not.toContain('alt="AvantStay"');
  expect(markup).not.toContain(hotel.timezone);
  expect(markup.match(/Hotel &amp; Spa/g)).toHaveLength(1);
});

test("setup shows progress, lot defaults and Back", async () => {
  auth.findStaff.mockResolvedValue({ userId: "user", propertyId: hotel.id });
  auth.setupProperty.mockResolvedValue(hotel);
  const markup = renderToStaticMarkup(await SetupPage());
  expect(markup).toContain("3 of 5");
  expect(markup).toContain('value="Public lot"');
  expect(markup).toContain(">Back</button>");
});
test("Back opens the previous property screen without changing membership", async () => {
  auth.findStaff.mockResolvedValue({ userId: "user", propertyId: hotel.id });
  auth.setupProperty.mockResolvedValue(hotel);
  const markup = renderToStaticMarkup(await SetupPage({ searchParams: Promise.resolve({ step: "property" }) }));
  expect(markup).toContain("2 of 5");
  expect(markup).toContain("Which property?");
});
test("the picker identifies properties already set up", async () => {
  auth.findStaff.mockResolvedValue(undefined);
  auth.listSetupProperties.mockResolvedValue([hotel]);
  auth.hasParkingSettings.mockResolvedValue(true);
  expect(renderToStaticMarkup(await SetupPage())).toContain("Already set up");
  auth.hasParkingSettings.mockResolvedValue(false);
});

test("signing back in resumes property selection before membership", async () => {
  auth.findStaff.mockResolvedValue(undefined);
  auth.listSetupProperties.mockResolvedValue([hotel]);
  const html = renderToStaticMarkup(await SetupPage());
  expect(html).toContain("Which property?");
  expect(html).toContain("2 of 5");
});
test("signing back in resumes the unfinished lot after membership", async () => {
  auth.findStaff.mockResolvedValue({ userId: "user", propertyId: hotel.id });
  auth.setupProperty.mockResolvedValue(hotel);
  const html = renderToStaticMarkup(await SetupPage());
  expect(html).toContain("Your lot");
  expect(html).toContain("3 of 5");
});

test("the property picker lists properties needing setup first, alphabetically in both groups", async () => {
  auth.findStaff.mockResolvedValue(undefined);
  const catalog = [
    { ...plain, id: 4, name: "Zebra Lodge", slug: "zebra" },
    { ...plain, id: 5, name: "Birch Lodge", slug: "birch" },
    { ...plain, id: 6, name: "Acorn Lodge", slug: "acorn" },
    { ...plain, id: 7, name: "Willow Lodge", slug: "willow" },
  ];
  auth.listSetupProperties.mockResolvedValue(catalog);
  auth.hasParkingSettings.mockImplementation(async (id: number) => id === 4 || id === 6);
  try {
    const html = renderToStaticMarkup(await SetupPage());
    const names = [...html.matchAll(/>([A-Za-z]+ Lodge)<\/span>/g)].map(match => match[1]);
    expect(names).toEqual(["Birch Lodge", "Willow Lodge", "Acorn Lodge", "Zebra Lodge"]);
  } finally {
    auth.hasParkingSettings.mockReset();
    auth.hasParkingSettings.mockResolvedValue(false);
  }
});
