import "server-only";
import QRCode from "qrcode";
import { guestPortalUrl } from "./portal-url";

export const qrConfigurationWarning =
  "Set NEXT_PUBLIC_SITE_URL to the public address of the guest portal to generate a QR code.";

export async function getGuestQrCode() {
  const url = guestPortalUrl(process.env.NEXT_PUBLIC_SITE_URL);
  if (!url) return null;

  const png = await QRCode.toDataURL(url, { width: 1200, margin: 4, errorCorrectionLevel: "M" });
  return { url, png };
}
