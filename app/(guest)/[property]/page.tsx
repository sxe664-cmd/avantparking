import { RememberedParking } from "./remembered-parking";
import { getSettings } from "@/lib/server/settings";
import { withPropertySlug, propertyBrand } from "@/lib/server/property-scope";
import { settingsSchema } from "@/lib/validation";
import { GuestShell, Unavailable } from "@/components/guest/shell";
import { ParkingForm } from "@/components/guest/parking-form";

export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { AppError } from "@/lib/server/errors";
import { registerAction } from "../actions";

export default async function RegistrationPage({ params }: { params: Promise<{ property: string }> }) {
  const { property } = await params;
  const brand = await withPropertySlug(property, propertyBrand).catch(error => {
    if (error instanceof AppError && error.code === "property_not_found") notFound();
    throw error;
  });
  const settings = await withPropertySlug(property, getSettings).catch(() => null);
  if (!settings || !settingsSchema.safeParse(settings).success) return <GuestShell brand={brand}><Unavailable /></GuestShell>;
  return <GuestShell brand={brand}><div className="mb-7"><h1 className="text-2xl font-semibold tracking-tight">Register your parking</h1><p className="mt-2 text-sm leading-6 text-muted-foreground">Enter your vehicle details and choose how long you need.</p></div><RememberedParking property={property} /><section className="rounded-xl border bg-white p-5 sm:p-7"><ParkingForm register={registerAction.bind(null, property)} settings={settings} initialNow={new Date().toISOString()} /></section></GuestShell>;
}
