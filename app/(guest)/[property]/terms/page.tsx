import { TERMS_TEMPLATE } from "@/components/guest/quote-confirmation";
import { withPropertySlug, propertyBrand } from "@/lib/server/property-scope";
import { AppError } from "@/lib/server/errors";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { GuestLegalPage } from "@/components/guest/legal-page";

export const metadata: Metadata = { title: "Parking Terms" };

export default async function TermsPage({ params }: { params: Promise<{ property: string }> }) {
  const { property } = await params;
  const brand = await withPropertySlug(property, propertyBrand).catch(error => {
    if (error instanceof AppError && error.code === "property_not_found") notFound();
    throw error;
  });
  const parkingOperator = brand.name;
  return <GuestLegalPage brand={brand} title="Parking Terms">
    {TERMS_TEMPLATE.map(section => <section key={section.title}>
      <h2>{section.title}</h2>
      <p>{section.text.replaceAll("{operator}", parkingOperator)}</p>
    </section>)}
  </GuestLegalPage>;
}
