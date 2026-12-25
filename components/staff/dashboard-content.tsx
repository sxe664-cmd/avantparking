"use client";

import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { setupHasPermits, setupPaymentsReady } from "@/app/staff/setup/actions";
import { Button } from "@/components/ui/button";
import { useState, useEffect } from "react";
import { formatInTimeZone } from "date-fns-tz";
import { dashboardHref, parseDashboardData, type DashboardData, type DashboardView } from "@/app/staff/dashboard-data";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { Settings } from "@/lib/types";
import { useJsonPolling } from "@/lib/use-json-polling";
import { DashboardFilters } from "./dashboard-filters";
import { NewPermit } from "./new-permit";
import { PermitsTable } from "./permits-table";
import { StaffStatus } from "./staff-status";

export interface DashboardProps {
  paymentsReady?: boolean; initial: DashboardData; settings: Settings; view: DashboardView;
}

export function StaffDashboardContent({ initial, settings, view, paymentsReady = true, initialHasPermits }: DashboardProps & { initialHasPermits: boolean }) {
  const { q, status, explicitStatus, paymentsTab } = view;
  const href = (tab = paymentsTab, permitId?: string) => dashboardHref(view, tab, permitId);
  const url = href().replace(/^\/staff/, "/staff/dashboard-data");
  const { data, stale, redirect, status: responseStatus } = useJsonPolling(url, 30_000, parseDashboardData);

  useEffect(() => {
    if (responseStatus === 401) {
      window.location.replace("/staff/login");
      return;
    }
    if (!redirect) return;
    const login = new URL(redirect);
    if (login.origin === window.location.origin && login.pathname === "/staff/login") {
      window.location.replace(login.pathname + login.search);
    }
  }, [redirect, responseStatus]);

  const { dashboard, now, permits, payments } = data && data.now > initial.now ? data : initial;
  const [canCharge, setCanCharge] = useState(paymentsReady);
  useEffect(() => {
    let active = true;
    void setupPaymentsReady().then(ready => { if (active) setCanCharge(ready); }).catch(() => {});
    return () => { active = false; };
  }, [now]);
  const [hasPermitHistory, setHasPermitHistory] = useState(initialHasPermits);
  const hasPermits = initialHasPermits || hasPermitHistory || permits.length > 0;
  useEffect(() => {
    if (initialHasPermits || hasPermitHistory || paymentsTab) return;
    let active = true;
    void setupHasPermits().then(found => { if (active && found) setHasPermitHistory(true); }).catch(() => {});
    return () => { active = false; };
  }, [now, initialHasPermits, hasPermitHistory, paymentsTab]);
  const updated = formatInTimeZone(now, settings.timezone, "h:mm a");
  const { capacity, activeCount, held, available } = dashboard;
  const barTotal = Math.max(capacity, activeCount + held, 1);
  const activeWidth = activeCount / barTotal * 100;
  const heldWidth = held / barTotal * 100;
  const date = (value: string) => formatDateTime(value, settings.timezone);
  const [period, setPeriod] = useState<CollectedPeriod>("today");
  const collected = { today: dashboard.revenueTodayCents, week: dashboard.revenueWeekCents, thirtyDays: dashboard.revenueThirtyDaysCents, month: dashboard.revenueMonthCents }[period];

  return (
    <>
      {!canCharge && <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning/5 p-3 text-sm"><p>Payments are not set up yet</p><Button asChild><Link href="/staff/settings#payments-heading">Finish setup</Link></Button></div>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Parking dashboard</h1>
        <NewPermit settings={settings} serverNow={now} />
      </div>
      {stale
        ? <p role="status" className="text-sm font-medium text-amber-700">Not updating. The parking system can’t be reached. This list is from {updated}.</p>
        : <p className="text-xs text-muted-foreground">Updated {updated}</p>}
      <section aria-label="Parking metrics" className="grid grid-cols-3 gap-2 text-center sm:gap-4">
        <Metric label="Active permits" value={`${activeCount} of ${capacity}`} />
        <Metric label="Available permits" value={available} />
        <Metric label={<>Collected{" "}<span className="relative inline-flex items-center">
          <select aria-label="Collected period" value={period} onChange={event => setPeriod(event.target.value as CollectedPeriod)}
            className="cursor-pointer appearance-none rounded bg-transparent pr-4 text-foreground underline decoration-dotted underline-offset-4 [field-sizing:content] focus-visible:outline-2">
            {collectedPeriods.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
          <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-0 size-3.5" />
        </span></>} value={formatMoney(collected)} />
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
            <PermitsTable hasPermits={hasPermits} permits={permits} serverNow={now} reminderMinutes={settings.reminderMinutes} timezone={settings.timezone} baseHref={href(false)} />
          </>
        )}
      </section>
    </>
  );
}

type CollectedPeriod = "today" | "week" | "thirtyDays" | "month";
const collectedPeriods: readonly (readonly [CollectedPeriod, string])[] = [
  ["today", "today"], ["week", "last 7 days"], ["thirtyDays", "last 30 days"], ["month", "this month"],
];

function Metric({ label, value }: { label: React.ReactNode; value: React.ReactNode }) {
  return <div className="min-w-0 rounded-lg border bg-card p-2.5 sm:p-4">
    <div className="text-xs text-muted-foreground sm:text-sm">{label}</div>
    <p className="mt-1.5 text-lg font-semibold tracking-tight tabular-nums sm:text-2xl">{value}</p>
  </div>;
}
