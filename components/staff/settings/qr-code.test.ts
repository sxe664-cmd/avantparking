import { afterEach, expect, it, vi } from "vitest";
import { getGuestQrCode } from "./qr-code";

const encode = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock("@/lib/server/property-scope", () => ({ propertyBrand: async () => ({ slug: "staff-hotel", name: "Staff Hotel", hasLogo: false }) }));
vi.mock("qrcode", () => ({ default: { toDataURL: encode } }));

afterEach(() => {
  vi.unstubAllEnvs();
  encode.mockReset();
});

it("encodes each portal URL once across concurrent and later requests", async () => {
  encode.mockResolvedValueOnce("first PNG").mockResolvedValueOnce("second PNG");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://first.example/settings");
  const first = { url: "https://first.example/sense28", png: "first PNG" };
  await expect(Promise.all([getGuestQrCode("sense28"), getGuestQrCode("sense28")])).resolves.toEqual([first, first]);
  await expect(getGuestQrCode("sense28")).resolves.toEqual(first);
  expect(encode).toHaveBeenCalledTimes(1);

  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://second.example/");
  await expect(getGuestQrCode("sense28")).resolves.toEqual({ url: "https://second.example/sense28", png: "second PNG" });
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", first.url);
  await expect(getGuestQrCode("sense28")).resolves.toEqual(first);
  expect(encode).toHaveBeenCalledTimes(2);
});

it("retries an encoding that failed", async () => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://retry.example/");
  encode.mockRejectedValueOnce(new Error("Encoding failed")).mockResolvedValueOnce("PNG");
  await expect(getGuestQrCode("sense28")).rejects.toThrow("Encoding failed");
  await expect(getGuestQrCode("sense28")).resolves.toEqual({ url: "https://retry.example/sense28", png: "PNG" });
});

it.each(["https://trailing.example", "https://trailing.example/"])("includes the property with site URL %s", async (site) => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", site);
  encode.mockResolvedValue("PNG");
  expect((await getGuestQrCode("hotel"))?.url).toBe("https://trailing.example/hotel");
});

it("uses the scoped staff property when the settings page supplies no slug", async () => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://settings.example");
  encode.mockResolvedValue("PNG");
  expect((await getGuestQrCode())?.url).toBe("https://settings.example/staff-hotel");
});
