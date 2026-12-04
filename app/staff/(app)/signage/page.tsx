import Image from "next/image";
import Link from "next/link";
import { PrintSign } from "@/components/staff/settings/qr-controls";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { Button } from "@/components/ui/button";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";
import styles from "./signage.module.css";

export const metadata = { title: "Parking signage | Avant Parking" };

export default async function SignagePage() {
  await requireStaff();
  const [{ propertyName }, qr] = await Promise.all([getSettings(), getGuestQrCode()]);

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
          <p className={styles.property}>{propertyName}</p>
          <h2 id="sign-title" className={styles.title}>Register your parking</h2>
          <Image
            src={qr.png}
            unoptimized
            loading="eager"
            alt="Scan this QR code to open the guest parking portal"
            width={340}
            height={340}
            className={styles.qr}
          />
          <ol className={styles.steps}>
            <li>Scan the QR code.</li>
            <li>Enter your room and vehicle details.</li>
            <li>Choose your parking and pay.</li>
          </ol>
          <p className={styles.url}>{qr.url}</p>
        </article>
      ) : (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-4 text-sm text-warning">
          {qrConfigurationWarning}
        </p>
      )}
    </main>
  );
}
