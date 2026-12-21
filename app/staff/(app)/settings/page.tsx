import { StaffList } from "@/components/staff/settings/staff-list";
import { listStaff, listRemovedStaff } from "@/lib/server/staff";
import { Download, ExternalLink } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { PaymentsForm } from "@/components/staff/settings/payments-form";
import { getStripeAccount } from "@/lib/server/stripe-account";
import { EmailForm } from "@/components/staff/settings/email-form";
import { PasswordForm } from "@/components/staff/settings/password-form";
import { CopyPortalUrl } from "@/components/staff/settings/qr-controls";
import { getGuestQrCode, qrConfigurationWarning } from "@/components/staff/settings/qr-code";
import { SettingsForm } from "@/components/staff/settings/settings-form";
import { Button } from "@/components/ui/button";
import { withProperty } from "@/lib/db";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";
import { AppError } from "@/lib/server/errors";
import { propertyBrand } from "@/lib/server/property-scope";
import { getMailAccount } from "@/lib/server/mail-account";
import styles from "../../staff.module.css";

export const metadata = { title: "Settings | Avant Parking" };

export default async function SettingsPage() {
  const staff = await requireStaff();
  const [settings, qr, { mailAccount, mailLoadError }, stripeAccount, brand, members, removedMembers] = await withProperty(staff.propertyId, () => Promise.all([
    getSettings(),
    getGuestQrCode(),
    getMailAccount().then(
      (mailAccount) => ({ mailAccount, mailLoadError: undefined }),
      (error: unknown) => ({
        mailAccount: null,
        mailLoadError: error instanceof AppError
          ? `Email settings could not be loaded. ${error.message}`
          : "Email settings could not be loaded. Refresh the page to try again. If this continues, ask your administrator to check the email configuration.",
      }),
    ),
    getStripeAccount(),
    propertyBrand(),
    listStaff(),
    listRemovedStaff(),
  ]));
  const timezones = Array.from(new Set([...Intl.supportedValuesOf("timeZone"), "UTC", settings.timezone])).sort();

  return (
    <main className={`${styles.settings} mx-auto max-w-3xl space-y-6`}>
      <h1 className="text-3xl font-semibold tracking-tight">Settings</h1>
      <SettingsForm settings={settings} timezones={timezones} qrSection={
        <section aria-labelledby="qr-heading" className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="qr-heading" className="text-lg font-semibold">QR code</h2>
            <Button asChild variant="outline">
              <Link href="/staff/signage">View signage <ExternalLink aria-hidden="true" /></Link>
            </Button>
          </div>
          {qr ? (
            <div className="flex flex-wrap items-center gap-5 sm:flex-nowrap">
              <Image
                src={qr.png}
                unoptimized
                alt="QR code for the guest parking portal"
                width={132}
                height={132}
                className="size-[132px] shrink-0 rounded-md border bg-white"
              />
              <div className="min-w-0 space-y-3">
                <p className="break-all text-sm font-medium">{qr.url}</p>
                <div className="flex flex-wrap gap-2">
                  <CopyPortalUrl url={qr.url} />
                  <Button asChild variant="outline">
                    <a href={qr.png} download="guest-parking-qr.png">
                      <Download aria-hidden="true" />
                      Download PNG
                    </a>
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 text-sm text-warning">
              {qrConfigurationWarning}
            </p>
          )}
        </section>
      } />
      <PaymentsForm account={stripeAccount} />
      <EmailForm propertyName={brand.name} account={mailAccount} staffEmail={staff.email} loadError={mailLoadError} />
      <StaffList removedMembers={removedMembers} members={members} currentUserId={staff.userId} />
      <PasswordForm />
    </main>
  );
}
