import { redirect } from "next/navigation";
import { withProperty } from "@/lib/db";
import { listPropertyIds, propertyBrand } from "@/lib/server/property-scope";
import { GuestShell } from "@/components/guest/shell";

export async function LegacyAddress({ policy = "" }: { policy?: string }) {
  const ids = await listPropertyIds();
  if (ids.length === 1) {
    const brand = await withProperty(ids[0], propertyBrand);
    redirect(`/${brand.slug}${policy ? `/${policy}` : ""}`);
  }
  return <GuestShell><p>Scan the parking sign at your lot, or ask the front desk.</p></GuestShell>;
}
