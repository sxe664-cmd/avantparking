import Link from "next/link";
import { getMailAccountHealth } from "@/lib/server/mail-account";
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
  const params = await searchParams;
  const view = dashboardView(params);
  const id = z.uuid().safeParse(params.permit).data;
  const [settings, snapshot, detail, mailHealthy] = await withProperty(staff.propertyId, () => Promise.all([
    getSettings(), readDashboard(view), id ? getPermitDetail(id) : null, getMailAccountHealth(),
  ]));
  const detailStatus = detail?.status === "active" && Date.parse(detail.endsAt) <= snapshot.now
    ? "expired" : detail?.status;

  return (
    <main className="grid gap-6">
      {!mailHealthy && <p role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 text-sm"><Link href="/staff/settings#email-heading">Guest emails are off. Connect Brevo.</Link></p>}
      <StaffDashboardView initial={snapshot} settings={settings} view={view} />
      {id && !detail && <p role="status" className="text-sm text-muted-foreground">This permit could not be found.</p>}
      {detail && detailStatus && <PermitDetailSheet key={detail.id} permit={detail} status={detailStatus} timezone={settings.timezone} closeHref={dashboardHref(view)} />}
    </main>
  );
}
