import type { Metadata } from "next";
import { GuestLegalPage } from "@/components/guest/legal-page";

export const metadata: Metadata = { title: "Refund Policy" };

export default function RefundsPage() {
  return <GuestLegalPage title="Refund Policy">
    <section>
      <h2>Once your permit is active</h2>
      <p>Parking fees are non-refundable once your permit is active, except where required by law or approved by the front desk.</p>
    </section>
    <section>
      <h2>If we cannot issue your permit</h2>
      <p>If we take a payment and cannot issue the permit or apply a paid extension, we automatically issue a refund to the original payment method. If your permit page says the refund needs attention, contact the front desk.</p>
    </section>
    <p>Approved refunds go back to the original payment method. Contact the front desk to ask about a refund.</p>
  </GuestLegalPage>;
}
