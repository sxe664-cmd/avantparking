import Link from "next/link";
import { Search } from "lucide-react";
import { z } from "zod";
import { NewPermit } from "@/components/staff/new-permit";
import { PermitDetailSheet } from "@/components/staff/permit-detail";
import { StaffStatus } from "@/components/staff/staff-status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatMoney } from "@/lib/format";
import { requireStaff } from "@/lib/server/auth";
import { getSettings } from "@/lib/server/settings";
import { getDashboard, getPermitDetail, listPayments, listPermits } from "@/lib/server/staff";
import type { Permit } from "@/lib/types";

const statuses = ["all", "active", "expired", "pending", "cancelled", "void"] as const;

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
  const status = z.enum(statuses).safeParse(params.status).data ?? "all";
  const id = z.uuid().safeParse(params.permit).data;
  const paymentsTab = params.tab === "payments";
  const search = new URLSearchParams();
  if (q) search.set("q", q);
  if (status !== "all") search.set("status", status);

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
          <span><span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-amber-400" />{held} held for checkout</span>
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
            <form action="/staff" method="get" className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b p-3 sm:flex">
              <div className="relative sm:w-full sm:max-w-sm">
                <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
                <Input key={q} name="q" aria-label="Search by plate, room, email or code" placeholder="Plate, room, email or code" defaultValue={q} maxLength={254} className="bg-background pl-9" />
              </div>
              <select key={status} name="status" aria-label="Permit status" defaultValue={status} className="h-9 rounded-md border bg-background px-2 text-sm capitalize focus-visible:ring-2 focus-visible:ring-ring">
                {statuses.map((value) => <option key={value} value={value}>{value === "all" ? "All statuses" : value[0].toUpperCase() + value.slice(1)}</option>)}
              </select>
              <Button type="submit" variant="outline" className="col-span-2">Apply filters</Button>
              {(q || status !== "all") && <Button asChild variant="ghost"><Link href="/staff">Clear</Link></Button>}
            </form>
            <Table className="table-fixed sm:table-auto">
              <TableHeader><TableRow>
                <TableHead>Vehicle</TableHead><TableHead className="hidden sm:table-cell">Room</TableHead>
                <TableHead className="hidden lg:table-cell">Email</TableHead>
                <TableHead>Status</TableHead><TableHead className="hidden sm:table-cell">Valid until</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {permits.map((permit) => {
                  return (
                    <TableRow key={permit.id}>
                      <TableCell className="whitespace-normal">
                        <Link href={href(false, permit.id)} prefetch={false} scroll={false} id={`permit-${permit.id}`}
                          aria-label={`Open permit ${permit.code} for ${permit.plate}`}
                          className="font-semibold break-words hover:underline">{permit.plate}</Link>
                        <p className="text-xs text-muted-foreground">{permit.code}<span className="sm:hidden"> · Room {permit.room}</span></p>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">{permit.room}</TableCell>
                      <TableCell className="hidden whitespace-normal break-all lg:table-cell">{permit.email}</TableCell>
                      <TableCell className="whitespace-normal">
                        <StaffStatus status={displayStatus(permit, now)} />
                        <p className="mt-0.5 text-xs text-muted-foreground sm:hidden">{date(permit.endsAt)}</p>
                      </TableCell>
                      <TableCell className="hidden whitespace-normal sm:table-cell">{date(permit.endsAt)}</TableCell>
                    </TableRow>
                  );
                })}
                {!permits.length && <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">No permits match these filters.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </>
        )}
      </section>
      {id && !detail && <p role="status" className="text-sm text-muted-foreground">This permit could not be found.</p>}
      {detail && <PermitDetailSheet key={detail.id} permit={detail} status={displayStatus(detail, now)} timezone={settings.timezone} closeHref={href()} />}
    </main>
  );
}
