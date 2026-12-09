import "server-only";
import QRCode from "qrcode";
import { guestPortalUrl } from "./portal-url";

export const qrConfigurationWarning =
  "Set NEXT_PUBLIC_SITE_URL to the public address of the guest portal to generate a QR code.";

const pngByUrl = new Map<string, Promise<string>>();

export async function getGuestQrCode() {
  const url = guestPortalUrl(process.env.NEXT_PUBLIC_SITE_URL);
  if (!url) return null;

  let png = pngByUrl.get(url);
  if (!png) {
    png = QRCode.toDataURL(url, { width: 1200, margin: 4, errorCorrectionLevel: "M" }).catch((error: unknown) => {
      pngByUrl.delete(url);
      throw error;
    });
    pngByUrl.set(url, png);
  }
  return { url, png: await png };
}
