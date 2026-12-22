import Link from "next/link";
import { ParkingSign } from "@/components/staff/parking-sign";
import { PrintSign } from "@/components/staff/settings/qr-controls";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { Button } from "@/components/ui/button";
import { withStaff } from "@/lib/server/auth";
import { propertyBrand } from "@/lib/server/property-scope";
import { getSettings } from "@/lib/server/settings";

export const metadata = { title: "Parking signage | Avant Parking" };

export default async function SignagePage() {
  const { brand, settings } = await withStaff(async () => ({ brand: await propertyBrand(), settings: await getSettings() }));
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
        <ParkingSign brand={brand} qr={qr} settings={settings} />
      ) : (
        <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-4 text-sm text-warning">
          {qrConfigurationWarning}
        </p>
      )}
    </main>
  );
}
