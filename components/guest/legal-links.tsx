import Link from "next/link";

const policies = [
  { href: "/terms", label: "Terms" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/refunds", label: "Refund Policy" },
] as const;

export function PaymentPolicyNotice() {
  const [terms, privacy, refunds] = policies.map(({ href, label }) => (
    <Link key={href} href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{label}</Link>
  ));
  return <p className="text-center text-sm leading-6 text-muted-foreground">
    By continuing, you agree to the {terms}, {privacy} and {refunds}.
  </p>;
}
