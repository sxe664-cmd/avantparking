import { cookies } from "next/headers";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { getPermitByToken } from "@/lib/server/checkout";
import type { GuestPermit } from "@/lib/types";
import { formatDateTime } from "@/lib/format";
import { permitState } from "@/components/guest/permit-state";
import { guestPermitCookie, readPermitTokens } from "@/components/guest/remembered-permits";

export async function RememberedParking({ timezone, reminderMinutes }: { timezone: string; reminderMinutes: number }) {
  let tokens: string[];
  try { tokens = readPermitTokens((await cookies()).get(guestPermitCookie)?.value); } catch { return null; }
  const permits = await Promise.all(tokens.map(async token => {
    let permit: GuestPermit | null;
    try { permit = await getPermitByToken(token); } catch { return null; }
    if (!permit) return null;
    const state = permitState(permit, new Date().getTime(), reminderMinutes);
    if (state !== "active" && state !== "expiring" && state !== "pending") return null;
    return <Link key={token} href={`/p/${token}`} className="flex min-h-12 items-center justify-between gap-3 rounded-xl border border-primary bg-white p-4 focus-visible:outline-2"><span><span className="block font-semibold">{state === "pending" ? "Finish your payment" : "View your parking"} · {permit.plate}</span>{state !== "pending" && <span className="mt-1 block text-sm text-muted-foreground">Until {formatDateTime(permit.endsAt, timezone)}</span>}</span><ChevronRight aria-hidden="true" className="size-5 shrink-0" /></Link>;
  }));
  return permits.some(Boolean) ? <nav aria-label="Your parking" className="mb-6 space-y-3">{permits}</nav> : null;
}
