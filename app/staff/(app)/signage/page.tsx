import Image from "next/image";
import Link from "next/link";
import { brandLogo } from "@/components/brand-logo";
import { PrintSign } from "@/components/staff/settings/qr-controls";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { Button } from "@/components/ui/button";
import { withStaff } from "@/lib/server/auth";
import { propertyBrand } from "@/lib/server/property-scope";
import styles from "./signage.module.css";

export const metadata = { title: "Parking signage | Avant Parking" };

export default async function SignagePage() {
  const brand = await withStaff(() => propertyBrand());
  const qr = await getGuestQrCode(brand.slug);

  return (
    <main className="mx-auto max-w-3xl space-y-5 print:max-w-none print:space-y-0">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <h1 className="text-3xl font-semibold tracking-tight">Parking signage</h1>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline"><Link href="/staff/settings">Settings</Link></Button>
          {qr && <PrintSign />}
        </div>
      </div>

      {qr ? (
        <article className={styles.sign} aria-labelledby="sign-title">
          <Image src={brandLogo(brand).src} alt={brandLogo(brand).alt} width={192} height={96} unoptimized loading="eager" className={styles.logo} style={{ height: 96, objectFit: "contain" }} />
          <p className="mb-4 text-xl font-semibold">{brand.name}</p>
          <h2 id="sign-title" className={styles.title}>Pay for parking</h2>
          <Image
            src={qr.png}
            unoptimized
            loading="eager"
            alt="Scan this QR code to open the guest parking portal"
            width={340}
            height={340}
            className={styles.qr}
          />
          <p className="mt-3 text-2xl font-semibold tracking-tight">{qr.url.replace(/^https?:\/\//, "")}</p>
          <ol role="list" className={styles.steps}>
            <li>Scan the QR code</li>
            <li>Enter your vehicle details and email</li>
            <li>Choose your parking and pay</li>
          </ol>
        </article>
      ) : (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-4 text-sm text-warning">
          {qrConfigurationWarning}
        </p>
      )}
    </main>
  );
}
