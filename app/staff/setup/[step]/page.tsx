import { setupDestination } from "../state";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { withStaff } from "@/lib/server/auth";
import { propertyBrand } from "@/lib/server/property-scope";
import { getSettings } from "@/lib/server/settings";
import { previousSetupStep } from "../steps";
import { PrintSetupSign, SetupServiceForm } from "../service-forms";
import { ParkingSign } from "@/components/staff/parking-sign";
import { finishSetup } from "../actions";
import { SetupFrame } from "../frame";

export default async function SetupScreen({ params }: { params: Promise<{ step: string }> }) {
  const { step } = await params;
  if (step !== "payments" && step !== "email" && step !== "sign") notFound();
  const { brand, staff, settings } = await withStaff(async staff => ({ staff, brand: await propertyBrand(), settings: await getSettings() }));
  const destination = await setupDestination(staff.propertyId);
  if (destination === "/staff" || destination === "/staff/setup") redirect(destination);
  const qr = step === "sign" ? await getGuestQrCode(brand.slug) : null;
  const description = step === "payments" ? "Guests pay into this property's own Stripe account."
    : step === "email" ? "Guests get their permit and reminders by email from this property's own address." : undefined;
  return <SetupFrame step={step} brand={brand} signedIn description={description}>
      {step !== "sign" ? <SetupServiceForm key={step} step={step} draftKey={`${staff.userId}-${staff.propertyId}`} /> : <>
        {qr ? <><ParkingSign brand={brand} qr={qr} settings={settings} /><div className="grid print:hidden"><PrintSetupSign /></div></> : <p role="status">{qrConfigurationWarning}</p>}
        <form action={finishSetup} className="print:hidden"><Button className="w-full" type="submit">Go to dashboard</Button></form>
        <Button asChild variant="outline" className="print:hidden"><Link href={previousSetupStep("sign").href}>Back</Link></Button>
      </>}
  </SetupFrame>;
}
