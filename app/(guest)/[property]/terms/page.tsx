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
    <section>
      <h2>Parking is at your own risk</h2>
      <p>To the fullest extent permitted by law, {parkingOperator} is not responsible or liable for damage to, theft of, or loss from your vehicle or its contents, or for personal injury. {parkingOperator} provides no bailment or security. Your vehicle remains in your care. By choosing to park, you accept these terms.</p>
    </section>
    <section>
      <h2>Your parking permit</h2>
      <p>Your permit covers only the registered vehicle for the time you paid for. Vehicles without a valid permit or vehicles that stay past the permit’s end time may be subject to action as permitted by law.</p>
    </section>
    <p>For questions about these terms, contact the front desk.</p>
  </GuestLegalPage>;
}
