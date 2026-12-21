import "server-only";
import QRCode from "qrcode";
import { propertyBrand } from "@/lib/server/property-scope";
import { guestPortalUrl } from "./portal-url";

export const qrConfigurationWarning =
  "The guest parking address is not set up yet. Please contact your parking administrator.";

const pngByUrl = new Map<string, Promise<string>>();

export async function getGuestQrCode(slug?: string) {
  const portal = guestPortalUrl(process.env.NEXT_PUBLIC_SITE_URL);
  if (!portal) return null;
  const url = `${portal}${slug ?? (await propertyBrand()).slug}`;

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
