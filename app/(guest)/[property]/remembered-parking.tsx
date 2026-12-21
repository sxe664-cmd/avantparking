import { cookies } from "next/headers";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { getPermitByToken } from "@/lib/server/checkout";
import { withPermitToken, propertyBrand } from "@/lib/server/property-scope";
import { getSettings } from "@/lib/server/settings";
import type { GuestPermit } from "@/lib/types";
import { formatDateTime } from "@/lib/format";
import { permitState } from "@/components/guest/permit-state";
import { guestPermitCookie, readPermitTokens } from "@/components/guest/remembered-permits";

// Each remembered permit shows in its own property's timezone and reminder window.
export async function RememberedParking({ property }: { property: string }) {
  let tokens: string[];
  try { tokens = readPermitTokens((await cookies()).get(guestPermitCookie)?.value); } catch { return null; }
  const permits = await Promise.all(tokens.map(async token => {
    let found: { permit: GuestPermit; timezone: string; reminderMinutes: number } | null;
    try {
      found = await withPermitToken(token, async (token) => {
        const permit = await getPermitByToken(token);
        return permit && (await propertyBrand()).slug === property ? { permit, ...await getSettings() } : null;
      });
    } catch { return null; }
    if (!found) return null;
    const { permit, timezone, reminderMinutes } = found;
    const now = new Date().getTime();
    const state = permitState(permit, now, reminderMinutes);
    const running = state === "active" || state === "expiring";
    // An expired permit can still have an extension waiting for payment.
    const unpaid = state !== "cancelled" && permit.orders.some(order => order.status === "pending" && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > now);
    if (!running && !unpaid) return null;
    return <Link key={token} href={`/p/${token}`} className="flex min-h-12 items-center justify-between gap-3 rounded-xl border border-primary bg-white p-4 focus-visible:outline-2"><span><span className="block font-semibold">{running ? "View your parking" : "Finish your payment"} · {permit.plate}</span>{running && <span className="mt-1 block text-sm text-muted-foreground">Until {formatDateTime(permit.endsAt, timezone)}</span>}</span><ChevronRight aria-hidden="true" className="size-5 shrink-0" /></Link>;
  }));
  return permits.some(Boolean) ? <nav aria-label="Your parking" className="mb-6 space-y-3">{permits}</nav> : null;
}
