import { afterEach, expect, it, vi } from "vitest";
import { getGuestQrCode } from "./qr-code";

const encode = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock("qrcode", () => ({ default: { toDataURL: encode } }));

afterEach(() => {
  vi.unstubAllEnvs();
  encode.mockReset();
});

it("encodes each portal URL once across concurrent and later requests", async () => {
  encode.mockResolvedValueOnce("first PNG").mockResolvedValueOnce("second PNG");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://first.example/settings");
  const first = { url: "https://first.example/", png: "first PNG" };
  await expect(Promise.all([getGuestQrCode(), getGuestQrCode()])).resolves.toEqual([first, first]);
  await expect(getGuestQrCode()).resolves.toEqual(first);
  expect(encode).toHaveBeenCalledTimes(1);

  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://second.example/");
  await expect(getGuestQrCode()).resolves.toEqual({ url: "https://second.example/", png: "second PNG" });
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", first.url);
  await expect(getGuestQrCode()).resolves.toEqual(first);
  expect(encode).toHaveBeenCalledTimes(2);
});

it("retries an encoding that failed", async () => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://retry.example/");
  encode.mockRejectedValueOnce(new Error("Encoding failed")).mockResolvedValueOnce("PNG");
  await expect(getGuestQrCode()).rejects.toThrow("Encoding failed");
  await expect(getGuestQrCode()).resolves.toEqual({ url: "https://retry.example/", png: "PNG" });
});
