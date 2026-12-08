import Link from "next/link";
import { z } from "zod";
import { DashboardFilters } from "@/components/staff/dashboard-filters";
import { DashboardRefresh } from "@/components/staff/dashboard-refresh";
import { PermitsTable } from "@/components/staff/permits-table";
import { NewPermit } from "@/components/staff/new-permit";
import { PermitDetailSheet } from "@/components/staff/permit-detail";
import { StaffStatus } from "@/components/staff/staff-status";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatMoney } from "@/lib/format";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";
import { getDashboard, getPermitDetail, listPayments, listPermits } from "@/lib/server/staff";
import type { Permit } from "@/lib/types";

const statuses = ["now", "all", "active", "expired", "pending", "cancelled", "void"] as const;

function displayStatus(permit: Permit, now: number) {
  return permit.status === "active" && Date.parse(permit.endsAt) <= now ? "expired" : permit.status;
}

async function dashboardSnapshot() {
  const dashboard = await getDashboard();
  return { dashboard, now: Date.now() };
}

export default async function StaffDashboard({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireStaff();
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 254) : "";
  const parsedStatus = z.enum(statuses).safeParse(params.status).data;
  const explicitStatus = parsedStatus === "now" ? undefined : parsedStatus;
  const status = explicitStatus ?? (q ? "all" : "now");
  const id = z.uuid().safeParse(params.permit).data;
  const paymentsTab = params.tab === "payments";
  const search = new URLSearchParams();
  if (q) search.set("q", q);
  if (explicitStatus) search.set("status", explicitStatus);

  function href(tab = paymentsTab, permitId?: string) {
    const next = new URLSearchParams(search);
    if (tab) next.set("tab", "payments");
    if (permitId) next.set("permit", permitId);
    return next.size ? `/staff?${next}` : "/staff";
  }

  const [settings, { dashboard, now }, permits, payments, detail] = await Promise.all([
    getSettings(), dashboardSnapshot(),
    paymentsTab ? [] : listPermits({ q, status }),
    paymentsTab ? listPayments() : [],
    id ? getPermitDetail(id) : null,
  ]);
  const { capacity, activeCount, held, available, expiringSoon, revenueTodayCents } = dashboard;
  const barTotal = Math.max(capacity, activeCount + held, 1);
  const activeWidth = activeCount / barTotal * 100;
  const heldWidth = held / barTotal * 100;
  const date = (value: string) => formatDateTime(value, settings.timezone);
  const metrics = [
    ["Active permits", `${activeCount} of ${capacity}`],
    ["Available permits", available],
    ["Expiring soon", expiringSoon],
    ["Collected today", formatMoney(revenueTodayCents)],
  ];

  return (
    <main className="grid gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Parking dashboard</h1>
        <NewPermit settings={settings} />
      </div>
      <DashboardRefresh serverNow={now} timezone={settings.timezone} />
      <section aria-label="Parking metrics" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-4">
        {metrics.map(([label, value]) => (
          <div key={label} className="rounded-lg border bg-card p-3 sm:p-4">
            <p className="text-sm text-muted-foreground">{label}</p>
            <p className="mt-1.5 text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">{value}</p>
          </div>
        ))}
      </section>
      <section aria-labelledby="capacity-heading" className="rounded-lg border bg-card p-4">
        <h2 id="capacity-heading" className="text-sm font-semibold">Authorized permit capacity</h2>
        <p className="mt-1 text-sm text-muted-foreground">Tracks permit authorizations. Physical parking occupancy is not measured.</p>
        <div aria-hidden="true" className="mt-3 flex h-2 overflow-hidden rounded-full bg-muted">
          <span className="bg-primary" style={{ width: `${activeWidth}%` }} />
          <span className="bg-amber-400" style={{ width: `${heldWidth}%` }} />
        </div>
        <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span><span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-primary" />{activeCount} active</span>
          {held > 0 && <span><span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-amber-400" />{held} being paid for</span>}
          <span><span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-muted ring-1 ring-border" />{available} available</span>
        </div>
      </section>
      <section aria-label={paymentsTab ? "Payments" : "Permits"} className="min-w-0 overflow-hidden rounded-lg border bg-card">
        <nav aria-label="Dashboard views" className="flex gap-5 border-b px-4">
          {([["Permits", false], ["Payments", true]] as const).map(([label, tab]) => (
            <Link key={label} href={href(tab)} aria-current={paymentsTab === tab ? "page" : undefined}
              className={`border-b-2 py-3 text-sm font-medium ${paymentsTab === tab ? "border-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{label}</Link>
          ))}
        </nav>
        {paymentsTab ? (
          <Table className="table-fixed sm:table-auto">
            <TableHeader><TableRow>
              <TableHead>Permit / payment</TableHead><TableHead className="hidden md:table-cell">Date</TableHead>
              <TableHead>Status</TableHead><TableHead className="text-right">Amount</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {payments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell className="whitespace-normal">
                    <Link href={href(true, payment.permitId)} prefetch={false} scroll={false} className="break-words font-medium hover:underline">{payment.permitCode}</Link>
                    <p className="text-xs text-muted-foreground">{payment.plate} · {payment.method === "stripe" ? "Card" : "Desk"} · <span className="capitalize">{payment.kind}</span></p>
                    <p className="mt-0.5 text-xs text-muted-foreground md:hidden">{date(payment.paidAt ?? payment.createdAt)}</p>
                  </TableCell>
                  <TableCell className="hidden whitespace-normal md:table-cell">{date(payment.paidAt ?? payment.createdAt)}</TableCell>
                  <TableCell className="whitespace-normal"><StaffStatus status={payment.status} /></TableCell>
                  <TableCell className="text-right whitespace-normal tabular-nums">
                    <span>{formatMoney(payment.amountCents)}</span>
                    {payment.refundedCents > 0 && <p className="text-xs text-muted-foreground">{formatMoney(payment.refundedCents)} refunded</p>}
                  </TableCell>
                </TableRow>
              ))}
              {!payments.length && <TableRow><TableCell colSpan={4} className="h-24 text-center text-muted-foreground">No payment history yet.</TableCell></TableRow>}
            </TableBody>
          </Table>
        ) : (
          <>
            <DashboardFilters key={`${q}:${status}:${Boolean(explicitStatus)}`} q={q} status={status} explicit={Boolean(explicitStatus)} />
            <PermitsTable permits={permits} serverNow={now} reminderMinutes={settings.reminderMinutes} timezone={settings.timezone} baseHref={href(false)} />
          </>
        )}
      </section>
      {id && !detail && <p role="status" className="text-sm text-muted-foreground">This permit could not be found.</p>}
      {detail && <PermitDetailSheet key={detail.id} permit={detail} status={displayStatus(detail, now)} timezone={settings.timezone} closeHref={href()} />}
    </main>
  );
}
