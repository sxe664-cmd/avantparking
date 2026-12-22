import { PAY_WITHIN_MINUTES } from "@/lib/parking";
import { RememberedParking } from "./remembered-parking";
import { getStripeAccount } from "@/lib/server/stripe-account";
import { expectedReservationErrors } from "@/lib/server/checkout";
import { getSettings } from "@/lib/server/settings";
import { withPropertySlug, propertyBrand } from "@/lib/server/property-scope";
import { staffCreateSchema, settingsSchema } from "@/lib/validation";
import { GuestShell, Unavailable } from "@/components/guest/shell";
import { ParkingForm } from "@/components/guest/parking-form";

export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { AppError } from "@/lib/server/errors";
import { registerAction } from "../actions";

export default async function RegistrationPage({ params, searchParams }: { params: Promise<{ property: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const { property } = await params;
  const query = await searchParams ?? {};
  const plate = staffCreateSchema.shape.plate.safeParse(query.plate);
  const email = staffCreateSchema.shape.email.safeParse(query.email);
  const prefill = { plate: plate.success ? plate.data : "", email: email.success ? email.data : "" };
  const brand = await withPropertySlug(property, propertyBrand).catch(error => {
    if (error instanceof AppError && error.code === "property_not_found") notFound();
    throw error;
  });
  const settings = await withPropertySlug(property, getSettings).catch(() => null);
  if (!settings || !settingsSchema.safeParse(settings).success) return <GuestShell brand={brand}><Unavailable /></GuestShell>;
  const account = await withPropertySlug(property, getStripeAccount);
  if (!account?.chargesEnabled) return <GuestShell brand={brand}><p role="status">{expectedReservationErrors.payments_not_configured}</p></GuestShell>;
  return <GuestShell brand={brand}><div className="mb-7"><h1 className="text-2xl font-semibold tracking-tight">Register your parking</h1><p className="mt-2 text-sm leading-6 text-muted-foreground">Enter your vehicle details and choose how long you need.</p></div><RememberedParking property={property} /><section className="rounded-xl border bg-white p-5 sm:p-7"><p className="mb-4 text-sm font-medium">Pay within {PAY_WITHIN_MINUTES} minutes of parking.</p><ParkingForm prefill={prefill} register={registerAction.bind(null, property)} settings={settings} initialNow={new Date().toISOString()} /></section></GuestShell>;
}
