import { setupDestination } from "../state";
import Image from "next/image";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { brandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { withStaff } from "@/lib/server/auth";
import { propertyBrand } from "@/lib/server/property-scope";
import { getSettings } from "@/lib/server/settings";
import { SetupProgress } from "../progress";
import { setupStep, previousSetupStep } from "../steps";
import { SetupServiceForm } from "../service-forms";
import { ParkingSign } from "@/components/staff/parking-sign";
import { PrintSign } from "@/components/staff/settings/qr-controls";
import { finishSetup } from "../actions";
import styles from "../../staff.module.css";

export default async function SetupScreen({ params }: { params: Promise<{ step: string }> }) {
  const { step } = await params;
  if (step !== "payments" && step !== "email" && step !== "sign") notFound();
  const { brand, staff, settings } = await withStaff(async staff => ({ staff, brand: await propertyBrand(), settings: await getSettings() }));
  const destination = await setupDestination(staff.propertyId);
  if (destination === "/staff" || destination === "/staff/setup") redirect(destination);
  const current = setupStep(step);
  const logo = brandLogo(brand);
  const qr = step === "sign" ? await getGuestQrCode(brand.slug) : null;
  return <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10 print:block print:min-h-0 print:p-0`}>
    <section className="grid w-full max-w-lg gap-5 rounded-xl border bg-card p-6 sm:p-8 print:max-w-none print:border-0 print:p-0">
      <header className="flex items-center gap-3 print:hidden"><Image src={logo.src} alt={logo.alt} width={80} height={44} unoptimized className="h-11 w-20 object-contain" /><span className="font-medium">{brand.name}</span></header>
      <div className="print:hidden"><SetupProgress step={step} /><h1 className="text-2xl font-semibold tracking-tight">{current.title}</h1></div>
      {step !== "sign" ? <SetupServiceForm key={step} step={step} draftKey={`${staff.userId}-${staff.propertyId}`} /> : <>
        {qr ? <><ParkingSign brand={brand} qr={qr} settings={settings} /><div className="grid print:hidden"><PrintSign /></div></> : <p role="status">{qrConfigurationWarning}</p>}
        <form action={finishSetup} className="print:hidden"><Button className="w-full" type="submit">Go to dashboard</Button></form>
        <Button asChild variant="outline" className="print:hidden"><Link href={previousSetupStep("sign").href}>Back</Link></Button>
      </>}
    </section>
  </main>;
}
