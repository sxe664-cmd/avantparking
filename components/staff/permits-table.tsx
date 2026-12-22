"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { countdownStage, startServerClock } from "@/lib/countdown";
import { formatDateTime } from "@/lib/format";
import type { DashboardData } from "@/app/staff/dashboard-data";
import { StaffStatus } from "./staff-status";
import { permitTimeLeft } from "./permit-time";
import { PermitActionsMenu } from "./permit-actions-menu";

export function PermitsTable({ permits, serverNow, reminderMinutes, timezone, baseHref, hasPermits }: {
  permits: DashboardData["permits"]; serverNow: number; reminderMinutes: number; timezone: string; baseHref: string; hasPermits: boolean;
}) {
  const [clock, setClock] = useState({ serverNow, now: serverNow });
  const now = clock.serverNow === serverNow ? clock.now : serverNow;
  useEffect(() => {
    const readNow = startServerClock(serverNow);
    const update = () => setClock({ serverNow, now: readNow() });
    const timer = setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [serverNow]);
  const date = (value: string) => formatDateTime(value, timezone);
  const router = useRouter();
  const permitHref = (id: string) => `${baseHref}${baseHref.includes("?") ? "&" : "?"}permit=${id}`;
  return (
    <Table className="table-fixed sm:table-auto">
      <TableHeader><TableRow>
        <TableHead>Vehicle</TableHead>
        <TableHead className="hidden lg:table-cell">Email</TableHead>
        <TableHead>Status / Time left</TableHead><TableHead className="hidden sm:table-cell">Valid until</TableHead>
        <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {permits.map((permit) => {
          return (
            // A click on any cell opens the permit. The plate stays the link for keyboards and screen readers.
            <TableRow key={permit.id} className="cursor-pointer hover:bg-muted/50 has-[a:focus-visible]:bg-muted/50"
              onClick={(event) => {
                if (!(event.target as Element).closest("a, button, [role=menu]")) router.push(permitHref(permit.id), { scroll: false });
              }}>
              <TableCell className="whitespace-normal">
                <Link href={permitHref(permit.id)} prefetch={false} scroll={false} id={`permit-${permit.id}`}
                  aria-label={`Open permit ${permit.code} for ${permit.plate}`}
                  className="font-semibold break-words hover:underline">{permit.plate}</Link>
                <p className="text-xs text-muted-foreground">{permit.code}</p>
              </TableCell>
              <TableCell className="hidden whitespace-normal break-all lg:table-cell">{permit.email}</TableCell>
              <TableCell className="whitespace-normal">
                <StaffStatus status={permit.status === "active" && Date.parse(permit.endsAt) <= now ? "expired" : permit.status} />
                <p className={`mt-1 text-xs tabular-nums ${countdownStage(Date.parse(permit.endsAt), now, reminderMinutes) === "expired" ? "text-red-700" : countdownStage(Date.parse(permit.endsAt), now, reminderMinutes) === "expiring" ? "text-amber-700" : "text-muted-foreground"}`}>{permitTimeLeft(permit.status, Date.parse(permit.endsAt), now)}</p>
                <p className="mt-0.5 text-xs text-muted-foreground sm:hidden">{date(permit.endsAt)}</p>
              </TableCell>
              <TableCell className="hidden whitespace-normal sm:table-cell">{date(permit.endsAt)}</TableCell>
              <TableCell className="w-12 px-1 text-right">
                <PermitActionsMenu permit={permit} href={action => `${permitHref(permit.id)}&action=${action}`} />
              </TableCell>
            </TableRow>
          );
        })}
        {!permits.length && <TableRow><TableCell colSpan={5} className="h-24 whitespace-normal text-center text-muted-foreground">{hasPermits ? "No permits match these filters." : "No cars parked yet. New permits appear here when guests pay."}</TableCell></TableRow>}
      </TableBody>
    </Table>
  );
}
