import Image from "next/image";
import Link from "next/link";
import avantStayLogo from "@/components/guest/avantstay-logo.png";
import { SignOutButton } from "@/components/staff/auth-forms";
import { StaffNav } from "@/components/staff/staff-nav";
import { requireStaff } from "@/lib/server/auth";
import styles from "../staff.module.css";

export const dynamic = "force-dynamic";

export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  await requireStaff();
  return (
    <>
      <header className={`${styles.staff} border-b bg-card print:hidden`}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 sm:flex-nowrap sm:px-6">
          <Link href="/staff" className="flex flex-1 items-center gap-3 font-semibold sm:flex-none">
            <Image src={avantStayLogo} alt="AvantStay" unoptimized className="h-auto w-16 shrink-0" />
            <span>Parking</span>
          </Link>
          <StaffNav />
          <SignOutButton compact />
        </div>
      </header>
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8 print:max-w-none print:p-0">{children}</div>
    </>
  );
}
