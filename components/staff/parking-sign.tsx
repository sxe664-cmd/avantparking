import Image from "next/image";
import { brandLogo } from "@/components/brand-logo";
import { formatMoney } from "@/lib/format";
import type { getSettings } from "@/lib/server/settings";
import type { propertyBrand } from "@/lib/server/property-scope";
import styles from "@/app/staff/(app)/signage/signage.module.css";

type Brand = Awaited<ReturnType<typeof propertyBrand>>;
type Settings = Awaited<ReturnType<typeof getSettings>>;

const steps = ["Scan the code", "Enter your plate and email", "Choose your time and pay"];

/** The printed guest sign, one US Letter page. On screen it is the same page scaled down, so the preview is the printout. */
export function ParkingSign({ brand, qr, settings }: { brand: Brand; qr: { png: string; url: string }; settings: Settings }) {
  const logo = brandLogo(brand);
  const rates = [
    settings.hourlyEnabled && `${formatMoney(settings.hourlyRateCents)} per hour`,
    settings.overnightEnabled && `${formatMoney(settings.nightlyRateCents)} per night`,
  ].filter(Boolean);
  return (
    <div className={styles.paper}>
      <article className={styles.sign} aria-labelledby="sign-title">
        <header className={styles.top}>
          <Image src={logo.src} alt={logo.alt} width={240} height={120} unoptimized loading="eager" className={styles.logo} />
          {!brand.hasLogo && <p className={styles.property}>{brand.name}</p>}
          <h2 id="sign-title" className={styles.title}>Pay for parking</h2>
        </header>
        <Image src={qr.png} unoptimized loading="eager" alt={`QR code that opens ${qr.url}`} width={600} height={600} className={styles.qr} />
        {rates.length > 0 && <p className={styles.rates}>{rates.join("  ·  ")}</p>}
        <ol className={styles.steps}>
          {steps.map(step => <li key={step}>{step}</li>)}
        </ol>
        <p className={styles.help}>Questions? Ask the front desk.</p>
      </article>
    </div>
  );
}
