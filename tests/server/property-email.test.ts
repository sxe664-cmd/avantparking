import { beforeEach, expect, it, vi } from "vitest";
import { sendPermitEmail } from "@/lib/server/email";
import type { Permit, Settings } from "@/lib/types";
const { send, brand, logo } = vi.hoisted(() => ({ send: vi.fn(), brand: vi.fn(), logo: vi.fn() }));
vi.mock("@/lib/server/mail-account", () => ({ sendAccountEmail: send }));
vi.mock("@/lib/server/property-scope", () => ({ propertyBrand: brand, propertyLogo: logo }));
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "test-property-email-secret");
  brand.mockResolvedValue({ slug: "hotel", name: "Hotel & Spa", hasLogo: true });
  send.mockReset(); logo.mockReset();
});
it.each([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"]])("attaches the property bytes as %s", async (type, extension) => {
  const bytes = Buffer.from([1, 2, 3]);
  logo.mockResolvedValue({ bytes, type });
  await sendPermitEmail("confirmation", { id: "permit", email: "guest@example.test", plate: "ABC", endsAt: "2026-12-04T18:00:00Z" } as Permit,
    { timezone: "America/New_York", propertyName: "Old name" } as Settings, 100, "confirmation:test");
  expect(send.mock.calls[0][0]).toMatchObject({ text: expect.stringContaining("Hotel & Spa"), html: expect.stringContaining('alt="Hotel &amp; Spa"'),
    attachments: [{ filename: `hotel.${extension}`, path: `data:${type};base64,AQID`, cid: "logo" }] });
});
it("attaches the AvantStay file when the property has no logo", async () => {
  brand.mockResolvedValue({ slug: "hotel", name: "Hotel", hasLogo: false });
  await sendPermitEmail("confirmation", { id: "permit", email: "guest@example.test", plate: "ABC", endsAt: "2026-12-04T18:00:00Z" } as Permit,
    { timezone: "UTC" } as Settings, 100, "confirmation:fallback");
  expect(send.mock.calls[0][0].attachments).toEqual([{ filename: "avantstay.png", path: expect.stringContaining("avantstay-logo.png"), cid: "logo" }]);
});
