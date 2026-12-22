import { setupDestination } from "../state";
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
import { SetupActions, SetupBack } from "../setup-actions";

export default async function SetupScreen({ params }: { params: Promise<{ step: string }> }) {
  const { step } = await params;
  if (step === "email") redirect("/staff/setup/sign");
  if (step !== "payments" && step !== "sign") notFound();
  const { brand, staff, settings } = await withStaff(async staff => ({ staff, brand: await propertyBrand(), settings: await getSettings() }));
  const destination = await setupDestination(staff.propertyId);
  if (destination === "/staff" || destination === "/staff/setup") redirect(destination);
  const qr = step === "sign" ? await getGuestQrCode(brand.slug) : null;
  const description = step === "payments" ? "Guests pay into this property's own Stripe account."
    : "Print it on Letter paper and post it where guests park. The code always opens this property's parking page.";
  return <SetupFrame step={step} brand={brand} signedIn description={description}>
      {step !== "sign" ? <SetupServiceForm key={step} step={step} draftKey={`${staff.userId}-${staff.propertyId}`} /> : <>
        {qr ? <div className="rounded-lg bg-muted/60 p-4 sm:p-6 print:bg-transparent print:p-0"><ParkingSign brand={brand} qr={qr} settings={settings} /></div>
          : <p role="status">{qrConfigurationWarning}</p>}
        <SetupActions back={<SetupBack href={previousSetupStep("sign").href} />}>
          {qr && <PrintSetupSign />}
          <form action={finishSetup} className="grid"><Button type="submit">Go to dashboard</Button></form>
        </SetupActions>
      </>}
  </SetupFrame>;
}
