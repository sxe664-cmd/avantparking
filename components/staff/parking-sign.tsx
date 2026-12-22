import { PAY_WITHIN_MINUTES } from "@/lib/parking";
import Image from "next/image";
import { brandLogo } from "@/components/brand-logo";
import { formatMoney } from "@/lib/format";
import type { getSettings } from "@/lib/server/settings";
import type { propertyBrand } from "@/lib/server/property-scope";
import styles from "@/app/staff/(app)/signage/signage.module.css";

type Brand = Awaited<ReturnType<typeof propertyBrand>>;
type Settings = Awaited<ReturnType<typeof getSettings>>;

/** The printed guest sign. Setup screen 6 and the Signage page both show this one sign. */
export function ParkingSign({ brand, qr, settings }: { brand: Brand; qr: { png: string; url: string }; settings: Settings }) {
  const logo = brandLogo(brand);
  return (
    <article className={styles.sign} aria-labelledby="sign-title">
      <Image src={logo.src} alt={logo.alt} width={192} height={96} unoptimized loading="eager" className={styles.logo} style={{ height: 96, objectFit: "contain" }} />
      <p className="mb-4 text-xl font-semibold">{brand.name}</p>
      <h2 id="sign-title" className={styles.title}>Pay for parking</h2>
      <Image src={qr.png} unoptimized loading="eager" alt="Scan this QR code to open the guest parking portal" width={340} height={340} className={styles.qr} />
      <p className="mt-3 text-2xl font-semibold tracking-tight">{qr.url.replace(/^https?:\/\//, "")}</p>
      <ul role="list" className="mt-3 text-lg font-medium">
        {settings.hourlyEnabled && <li>{formatMoney(settings.hourlyRateCents)} per hour</li>}
        {settings.overnightEnabled && <li>{formatMoney(settings.nightlyRateCents)} per night</li>}
      </ul>
      <p className="mt-3 text-xl font-semibold">Pay within {PAY_WITHIN_MINUTES} minutes of parking.</p>
      <ol role="list" className={styles.steps}>
        <li>Scan the QR code</li>
        <li>Enter your vehicle details and email</li>
        <li>Choose your parking and pay</li>
      </ol>
    </article>
  );
}
