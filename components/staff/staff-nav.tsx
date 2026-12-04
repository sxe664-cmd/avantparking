"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

const links = [
  { href: "/staff", label: "Dashboard" },
  { href: "/staff/settings", label: "Settings" },
  { href: "/staff/signage", label: "Signage" },
];

export function StaffNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Staff navigation" className="order-last flex w-full gap-1 sm:order-none sm:w-auto">
      {links.map(({ href, label }) => (
        <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined}
          className={cn("rounded-md px-3 py-2 text-sm font-medium hover:bg-muted",
            pathname === href ? "bg-muted text-foreground" : "text-muted-foreground")}>{label}</Link>
      ))}
    </nav>
  );
}
