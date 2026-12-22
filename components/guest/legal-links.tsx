"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";

const PropertyContext = createContext<string | undefined>(undefined);

export function GuestPropertyProvider({ property, children }: { property: string; children: ReactNode }) {
  return <PropertyContext value={property}>{children}</PropertyContext>;
}

const policies = [
  { href: "/terms", label: "Terms" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/refunds", label: "Refund Policy" },
] as const;

export function PaymentPolicyNotice() {
  const params = useParams<{ property?: string }>();
  const property = useContext(PropertyContext) ?? params.property;
  const prefix = property ? `/${property}` : "";
  const [terms, privacy, refunds] = policies.map(({ href, label }) => (
    <Link key={href} href={`${prefix}${href}`} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{label}</Link>
  ));
  return <p className="text-center text-sm leading-6 text-muted-foreground">
    By continuing, you agree to the {terms}, {privacy} and {refunds}.
  </p>;
}
