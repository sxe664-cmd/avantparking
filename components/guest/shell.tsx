import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import avantStayLogo from "./avantstay-logo.png";
import { GuestLegalNav } from "./legal-links";

export function GuestShell({ children }: { children: ReactNode }) {
  return <div className="min-h-dvh bg-background">
    <header className="border-b bg-white">
      <div className="mx-auto flex min-h-16 max-w-xl items-center justify-between gap-3 px-5 py-2">
        <Link href="/" className="inline-flex min-h-11 items-center">
          <Image src={avantStayLogo} alt="AvantStay" unoptimized className="h-auto w-16 sm:w-20" />
        </Link>
        <span className="text-xs text-muted-foreground">Guest parking</span>
      </div>
    </header>
    <main className="mx-auto max-w-xl px-5 py-8 sm:py-12">{children}</main>
    <footer className="mx-auto max-w-xl px-5 pb-8 text-center text-sm leading-5 text-muted-foreground">
      <p>Need a hand? Your front desk can help with parking.</p>
      <GuestLegalNav />
    </footer>
  </div>;
}

export function Unavailable() {
  return <section className="rounded-xl border bg-white p-6"><h1 className="text-xl font-semibold">Online parking is temporarily unavailable</h1><p className="mt-3 text-sm leading-6 text-muted-foreground">We can’t load the parking settings right now. Please contact the front desk to arrange parking.</p></section>;
}
