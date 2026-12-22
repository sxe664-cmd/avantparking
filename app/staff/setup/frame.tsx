import type { ReactNode } from "react";
import Image from "next/image";
import { brandLogo, type Brand } from "@/components/brand-logo";
import { SignOutButton } from "@/components/staff/auth-forms";
import styles from "../staff.module.css";
import { SetupProgress } from "./progress";
import { setupStep, type SetupStep } from "./steps";

export function SetupFrame({ step, brand, signedIn = false, title, description, children }: {
  step: SetupStep; brand?: Brand; signedIn?: boolean; title?: string; description?: string; children: ReactNode;
}) {
  const logo = brandLogo(brand);
  return (
    <main className={`${styles.staff} grid min-h-dvh items-start justify-items-center px-4 py-10 print:block print:min-h-0 print:p-0`}>
      <section className="grid w-full max-w-lg gap-5 rounded-xl border bg-card p-6 sm:p-8 print:max-w-none print:border-0 print:p-0">
        <header className="flex items-center gap-3 print:hidden">
          <Image src={logo.src} alt={logo.alt} width={176} height={56} unoptimized className="h-14 w-auto max-w-44 shrink-0 object-contain object-left" />
          {brand && !brand.hasLogo && <span className="min-w-0 break-words text-sm font-medium">{brand.name}</span>}
          {signedIn && <SignOutButton compact />}
        </header>
        <div className="print:hidden">
          <SetupProgress step={step} />
          <h1 className="text-2xl font-semibold tracking-tight">{title ?? setupStep(step).title}</h1>
          {description && <p className="mt-2 text-sm text-muted-foreground">{description}</p>}
        </div>
        {children}
      </section>
    </main>
  );
}
