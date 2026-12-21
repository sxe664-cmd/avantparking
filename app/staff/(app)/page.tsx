import { getStripeAccount } from "@/lib/server/stripe-account";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { setupStep } from "../setup/steps";
import { z } from "zod";
import { StaffDashboardView } from "@/components/staff/dashboard-view";
import { PermitDetailSheet } from "@/components/staff/permit-detail";
import { withProperty } from "@/lib/db";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";
import { getPermitDetail } from "@/lib/server/staff";
import { dashboardHref, dashboardView } from "../dashboard-data";
import { readDashboard } from "../read-dashboard";

export default async function StaffDashboard({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const staff = await requireStaff();
  const pending = (await cookies()).get(`setup-progress-${staff.userId}-${staff.propertyId}`)?.value;
  if (pending === "payments" || pending === "email" || pending === "sign") redirect(setupStep(pending).href);
  const paymentsReady = await withProperty(staff.propertyId, async () => !!(await getStripeAccount())?.chargesEnabled);
  const params = await searchParams;
  const view = dashboardView(params);
  const id = z.uuid().safeParse(params.permit).data;
  const [settings, snapshot, detail] = await withProperty(staff.propertyId, () => Promise.all([
    getSettings(), readDashboard(view), id ? getPermitDetail(id) : null,
  ]));
  const detailStatus = detail?.status === "active" && Date.parse(detail.endsAt) <= snapshot.now
    ? "expired" : detail?.status;

  return (
    <main className="grid gap-6">
      <StaffDashboardView initial={snapshot} paymentsReady={paymentsReady} settings={settings} view={view} />
      {id && !detail && <p role="status" className="text-sm text-muted-foreground">This permit could not be found.</p>}
      {detail && detailStatus && <PermitDetailSheet key={detail.id} permit={detail} status={detailStatus} timezone={settings.timezone} closeHref={dashboardHref(view)} />}
    </main>
  );
}
