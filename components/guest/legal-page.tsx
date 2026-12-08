import type { ReactNode } from "react";
import { GuestShell } from "./shell";

export const parkingOperator = "Sense28";

export function GuestLegalPage({ title, children }: { title: string; children: ReactNode }) {
  return <GuestShell>
    <h1 className="mb-6 text-2xl font-semibold tracking-tight">{title}</h1>
    <article className="space-y-5 rounded-xl border bg-white p-5 text-base leading-7 sm:p-7 [&_h2]:mb-1 [&_h2]:font-semibold">
      {children}
    </article>
  </GuestShell>;
}
