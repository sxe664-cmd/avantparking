"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { countdownStage, startServerClock } from "@/lib/countdown";
import { formatDateTime } from "@/lib/format";
import type { DashboardData } from "@/app/staff/dashboard-data";
import { StaffStatus } from "./staff-status";
import { permitTimeLeft } from "./permit-time";

export function PermitsTable({ permits, serverNow, reminderMinutes, timezone, baseHref }: {
  permits: DashboardData["permits"]; serverNow: number; reminderMinutes: number; timezone: string; baseHref: string;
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
  const permitHref = (id: string) => `${baseHref}${baseHref.includes("?") ? "&" : "?"}permit=${id}`;
  return (
    <Table className="table-fixed sm:table-auto">
      <TableHeader><TableRow>
        <TableHead>Vehicle</TableHead><TableHead className="hidden sm:table-cell">Room</TableHead>
        <TableHead className="hidden lg:table-cell">Email</TableHead>
        <TableHead>Status / Time left</TableHead><TableHead className="hidden sm:table-cell">Valid until</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {permits.map((permit) => {
          return (
            <TableRow key={permit.id}>
              <TableCell className="whitespace-normal">
                <Link href={permitHref(permit.id)} prefetch={false} scroll={false} id={`permit-${permit.id}`}
                  aria-label={`Open permit ${permit.code} for ${permit.plate}`}
                  className="font-semibold break-words hover:underline">{permit.plate}</Link>
                <p className="text-xs text-muted-foreground">{permit.code}{permit.room && <span className="sm:hidden"> · Room {permit.room}</span>}</p>
              </TableCell>
              <TableCell className="hidden sm:table-cell">{permit.room || "—"}</TableCell>
              <TableCell className="hidden whitespace-normal break-all lg:table-cell">{permit.email}</TableCell>
              <TableCell className="whitespace-normal">
                <StaffStatus status={permit.status === "active" && Date.parse(permit.endsAt) <= now ? "expired" : permit.status} />
                <p className={`mt-1 text-xs tabular-nums ${countdownStage(Date.parse(permit.endsAt), now, reminderMinutes) === "expired" ? "text-red-700" : countdownStage(Date.parse(permit.endsAt), now, reminderMinutes) === "expiring" ? "text-amber-700" : "text-muted-foreground"}`}>{permitTimeLeft(permit.status, Date.parse(permit.endsAt), now)}</p>
                <p className="mt-0.5 text-xs text-muted-foreground sm:hidden">{date(permit.endsAt)}</p>
              </TableCell>
              <TableCell className="hidden whitespace-normal sm:table-cell">{date(permit.endsAt)}</TableCell>
            </TableRow>
          );
        })}
        {!permits.length && <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">No permits match these filters.</TableCell></TableRow>}
      </TableBody>
    </Table>
  );
}
