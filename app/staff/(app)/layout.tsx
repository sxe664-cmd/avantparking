import Link from "next/link";
import { ParkingSquare } from "lucide-react";
import { SignOutButton } from "@/components/staff/auth-forms";
import { StaffNav } from "@/components/staff/staff-nav";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  await requireStaff();
  const { propertyName } = await getSettings();
  return (
    <>
      <header className="border-b bg-card print:hidden">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 sm:flex-nowrap sm:px-6">
          <Link href="/staff" className="flex min-w-0 flex-1 items-center gap-2.5 font-semibold sm:max-w-[40%] sm:flex-none">
            <ParkingSquare aria-hidden="true" className="size-5 shrink-0" />
            <span className="truncate">{propertyName}</span>
          </Link>
          <StaffNav />
          <SignOutButton compact />
        </div>
      </header>
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8 print:max-w-none print:p-0">{children}</div>
    </>
  );
}
