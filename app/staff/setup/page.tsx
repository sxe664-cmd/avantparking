import Image from "next/image";
import { redirect } from "next/navigation";
import { brandLogo } from "@/components/brand-logo";
import { SignOutButton } from "@/components/staff/auth-forms";
import { findStaff, hasParkingSettings, listSetupProperties, requireVerifiedStaffUser, setupProperty } from "@/lib/server/auth";
import styles from "../staff.module.css";
import { LotForm, PropertyForm } from "./forms";

export default async function SetupPage() {
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  if (staff && await hasParkingSettings(staff.propertyId)) redirect("/staff");
  const property = staff && await setupProperty(staff.propertyId);
  if (staff && !property) throw new Error("Staff property could not be found.");
  const properties = staff ? [] : await listSetupProperties();
  return (
    <main className={`${styles.staff} grid min-h-dvh place-items-center px-4 py-10`}>
      <section className="w-full max-w-lg rounded-xl border bg-card p-6 sm:p-8">
        <div className="mb-5 flex items-center justify-between">
          <Image src={brandLogo(property || undefined).src} alt={brandLogo(property || undefined).alt} width={80} height={44} unoptimized className="h-11 w-20 object-contain" />
          <SignOutButton compact />
        </div>
        {property ? (
          <>
            <h1 className="text-2xl font-semibold tracking-tight">Your lot</h1>
            <p className="mt-2 mb-6 text-sm text-muted-foreground">{property.name} · {property.timezone}</p>
            <LotForm />
          </>
        ) : (
          <>
            <h1 className="text-2xl font-semibold tracking-tight">Which property?</h1>
            <p className="mt-2 mb-6 text-sm text-muted-foreground">Join the property where you work to manage its parking.</p>
            <PropertyForm properties={properties} />
          </>
        )}
      </section>
    </main>
  );
}
