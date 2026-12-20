import { RememberedParking } from "./remembered-parking";
import { getSettings } from "@/lib/server/settings";
import { withGuestProperty } from "@/lib/server/property-scope";
import { settingsSchema } from "@/lib/validation";
import { GuestShell, Unavailable } from "@/components/guest/shell";
import { ParkingForm } from "@/components/guest/parking-form";

export const dynamic = "force-dynamic";

export default async function RegistrationPage() {
  const settings = await withGuestProperty(getSettings).catch(() => null);
  if (!settings || !settingsSchema.safeParse(settings).success) return <GuestShell><Unavailable /></GuestShell>;
  return <GuestShell><div className="mb-7"><h1 className="text-2xl font-semibold tracking-tight">Register your parking</h1><p className="mt-2 text-sm leading-6 text-muted-foreground">Enter your vehicle details and choose how long you need.</p></div><RememberedParking timezone={settings.timezone} reminderMinutes={settings.reminderMinutes} /><section className="rounded-xl border bg-white p-5 sm:p-7"><ParkingForm settings={settings} initialNow={new Date().toISOString()} /></section></GuestShell>;
}
