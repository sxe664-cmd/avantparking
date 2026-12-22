vi.mock("@/app/staff/setup/state", () => ({ setupDestination: async () => "/staff/setup" }));
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined, set: (key: string, value: string) => jar.set(key, value) }) }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(path); } }));
vi.mock("@/lib/server/auth", () => ({
  requireVerifiedStaffUser: async () => ({ id: "new-person" }),
  findStaff: async () => ({ propertyId: 2 }), hasParkingSettings: async () => false,
  setupProperty: async () => ({ id: 2, name: "Hotel", slug: "hotel", timezone: "UTC", hasLogo: true }), listSetupProperties: async () => [],
}));
vi.mock("@/components/staff/auth-forms", () => ({ SignOutButton: () => null }));
import { saveLotDraft } from "@/app/staff/setup/actions";
import SetupPage from "@/app/staff/setup/page";
it("Back saves every entered lot value and returning fills them in", async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ lotName: "West lot", capacity: "42", hourlyRateCents: "4.25", nightlyRateCents: "30" })) form.set(key, value);
  await expect(saveLotDraft(form)).rejects.toThrow("/staff/setup?step=property");
  const html = renderToStaticMarkup(await SetupPage());
  for (const value of ["West lot", "42", "4.25", "30"]) expect(html).toContain(`value="${value}"`);
});
