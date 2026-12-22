import Image from "next/image";
import Link from "next/link";
import { brandLogo } from "@/components/brand-logo";
import { SignOutButton } from "@/components/staff/auth-forms";
import { StaffNav } from "@/components/staff/staff-nav";
import { withStaff } from "@/lib/server/auth";
import { propertyBrand } from "@/lib/server/property-scope";
import styles from "../staff.module.css";

export const dynamic = "force-dynamic";

export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  const brand = await withStaff(() => propertyBrand());
  return (
    <>
      <header className={`${styles.staff} border-b bg-card print:hidden`}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 sm:flex-nowrap sm:px-6">
          <Link href="/staff" className="flex min-w-0 flex-1 items-center gap-3 sm:flex-none">
            <Image src={brandLogo(brand).src} alt={brandLogo(brand).alt} width={176} height={56} unoptimized className="h-14 w-auto max-w-44 shrink-0 object-contain object-left" />
            {/* A property logo already shows the name; the AvantStay fallback does not. */}
            {!brand.hasLogo && <span className="max-w-48 truncate text-sm font-medium">{brand.name}</span>}
          </Link>
          <StaffNav />
          <SignOutButton compact />
        </div>
      </header>
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8 print:max-w-none print:p-0">{children}</div>
    </>
  );
}
