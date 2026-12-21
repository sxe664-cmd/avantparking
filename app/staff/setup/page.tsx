import { setupDestination } from "./state";
import { cookies } from "next/headers";
import { setupStep } from "./steps";
import { redirect } from "next/navigation";
import { findStaff, hasParkingSettings, listSetupProperties, requireVerifiedStaffUser, setupProperty } from "@/lib/server/auth";
import { SetupFrame } from "./frame";
import { LotForm, PropertyForm } from "./forms";

export default async function SetupPage({ searchParams }: { searchParams?: Promise<{ step?: string }> } = {}) {
  const requested = (await searchParams)?.step;
  const back = requested === "property";
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  const destination = await setupDestination(staff?.propertyId);
  if (destination === "/staff" || (destination !== "/staff/setup" && staff && !back && requested !== "lot")) redirect(destination);
  const property = staff && await setupProperty(staff.propertyId);
  if (staff && !property) throw new Error("Staff property could not be found.");
  const catalog = staff ? (property ? [property] : []) : await listSetupProperties();
  let draft: Record<string, string> = {};
  if (staff) {
    try { draft = JSON.parse(decodeURIComponent((await cookies()).get(`setup-lot-${user.id}-${staff.propertyId}`)?.value || "%7B%7D")); }
    catch { /* Ignore an old or invalid draft. */ }
  }
  const current = setupStep(property && !back ? "lot" : "property");
  const properties = await Promise.all(catalog.map(async property => ({ ...property, ready: await hasParkingSettings(property.id) })));
  return (
    <SetupFrame
      step={current.id}
      brand={property && !back ? property : undefined}
      signedIn
      description={current.id === "property" ? "Join the property where you work to manage its parking." : undefined}
    >
      {property && !back
        ? <LotForm draft={draft} draftKey={`${user.id}-${property.id}`} />
        : <PropertyForm properties={properties} />}
    </SetupFrame>
  );
}
