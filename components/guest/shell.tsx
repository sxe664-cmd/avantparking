import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { brandLogo, type Brand } from "@/components/brand-logo";

export function GuestShell({ children, brand }: { children: ReactNode; brand?: Brand }) {
  return <div className="min-h-dvh bg-background">
    <header className="border-b bg-white">
      <div className="mx-auto flex min-h-16 max-w-xl items-center justify-between gap-3 px-5 py-2">
        <Link href={brand ? `/${brand.slug}` : "/"} className="inline-flex min-h-11 min-w-0 items-center gap-3">
          <Image src={brandLogo(brand).src} alt={brandLogo(brand).alt} width={176} height={56} unoptimized className="h-14 w-auto max-w-44 shrink-0 object-contain object-left" />
          {brand && !brand.hasLogo && <span className="truncate text-sm font-medium">{brand.name}</span>}
        </Link>
        <span className="text-xs text-muted-foreground">Guest parking</span>
      </div>
    </header>
    <main className="mx-auto max-w-xl px-5 py-8 sm:py-12">{children}</main>
    <footer className="mx-auto max-w-xl px-5 pb-8 text-center text-sm leading-5 text-muted-foreground">
      <p>Need a hand? Your front desk can help with parking.</p>
    </footer>
  </div>;
}

export function Unavailable() {
  return <section className="rounded-xl border bg-white p-6"><h1 className="text-xl font-semibold">Online parking is temporarily unavailable</h1><p className="mt-3 text-sm leading-6 text-muted-foreground">We can’t load the parking settings right now. Please contact the front desk to arrange parking.</p></section>;
}
