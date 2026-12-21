import { GuestShell } from "@/components/guest/shell";
export default function PropertyNotFound() {
  return <GuestShell><h1 className="text-xl font-semibold">Parking property not found</h1><p className="mt-3">Scan the parking sign at your lot, or ask the front desk.</p></GuestShell>;
}
