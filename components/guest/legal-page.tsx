import type { ReactNode } from "react";
import { GuestShell } from "./shell";


export function GuestLegalPage({ title, children, brand }: { title: string; children: ReactNode; brand: { slug: string; name: string; hasLogo: boolean } }) {
  return <GuestShell brand={brand}>
    <h1 className="mb-6 text-2xl font-semibold tracking-tight">{title}</h1>
    <article className="space-y-5 rounded-xl border bg-white p-5 text-base leading-7 sm:p-7 [&_h2]:mb-1 [&_h2]:font-semibold">
      {children}
    </article>
  </GuestShell>;
}
