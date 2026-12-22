import { withPropertySlug, propertyBrand } from "@/lib/server/property-scope";
import { AppError } from "@/lib/server/errors";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { GuestLegalPage } from "@/components/guest/legal-page";

export const metadata: Metadata = { title: "Privacy Policy" };

export default async function PrivacyPage({ params }: { params: Promise<{ property: string }> }) {
  const { property } = await params;
  const brand = await withPropertySlug(property, propertyBrand).catch(error => {
    if (error instanceof AppError && error.code === "property_not_found") notFound();
    throw error;
  });
  const parkingOperator = brand.name;
  return <GuestLegalPage brand={brand} title="Privacy Policy">
    <section>
      <h2>Information we collect</h2>
      <p>When you register, {parkingOperator} collects your license plate, vehicle make, email address and selected parking duration and type. We keep records of permits, payments, refunds and parking emails.</p>
    </section>
    <section>
      <h2>How we use your information</h2>
      <p>We use this information to issue and manage permits, process payments and refunds, send parking emails and help you with your parking. Authorized staff can look up your permit and contact details to help you. Anyone with your permit link can view your permit, so share it carefully.</p>
    </section>
    <section>
      <h2>Services that process information</h2>
      <ul className="list-disc space-y-2 pl-5">
        <li>Amazon Web Services (Lightsail, in the United States) hosts the parking app and handles requests to it.</li>
        <li>Supabase stores parking records and handles staff sign-in.</li>
        <li>Stripe processes card payments and refunds. Stripe receives your email address and the order details needed for checkout. You enter your card details on Stripe’s checkout page. The parking app stores payment references and amounts and never stores card numbers.</li>
        <li>AvantStay&apos;s email provider, Brevo, delivers parking confirmations, extension notices and, when enabled, expiry reminders and notices. It processes your email address and the contents of those messages, including your permit link.</li>
      </ul>
    </section>
    <section>
      <h2>Cookies</h2>
      <p>The parking app uses sign-in cookies for staff. Guest parking does not require an account. When you start payment, we save a cookie on this browser for up to one year so you can return to your five most recent permits from the booking page. This cookie contains private permit links, is available only to the server, and is not used for advertising. Anyone using this browser can open those permits. Clearing your cookies removes this shortcut; your permit links still work.</p>
    </section>
    <p>For questions about your information, contact the front desk.</p>
  </GuestLegalPage>;
}
