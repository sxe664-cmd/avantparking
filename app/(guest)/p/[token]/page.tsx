import { PermitCountdown } from "@/components/guest/permit-countdown";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getPermitByToken, settleCheckoutSession } from "@/lib/server/checkout";
import { getSettings } from "@/lib/server/settings";
import { formatDateTime, formatMoney } from "@/lib/format";
import { settingsSchema } from "@/lib/validation";
import { GuestShell, Unavailable } from "@/components/guest/shell";
import { ParkingForm } from "@/components/guest/parking-form";
import { RefreshStatus } from "@/components/guest/refresh-status";
import { HoldControls } from "@/components/guest/hold-controls";
import { permitState } from "@/components/guest/permit-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your parking permit", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function PermitPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ session_id?: string | string[]; checkout?: string | string[] }> }) {
  const { token } = await params;
  const search = await searchParams;
  let permit = await getPermitByToken(token);
  if (!permit) notFound();
  let settlementFailed = false;
  if (typeof search.session_id === "string" && permit.orders.some((order) => order.stripeSessionId === search.session_id && order.status !== "paid")) {
    try {
      await settleCheckoutSession(search.session_id);
    } catch { settlementFailed = true; }
    permit = await getPermitByToken(token);
    if (!permit) notFound();
  }
  const settings = await getSettings().catch(() => null);
  if (!settings || !settingsSchema.safeParse(settings).success) return <GuestShell><Unavailable /></GuestShell>;
  const now = new Date();
  const state = permitState(permit, now.getTime(), settings.reminderMinutes);
  const active = state === "active" || state === "expiring";
  const pendingOrder = permit.orders.some((order) => order.status === "pending" && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > now.getTime());
  const refundOrders = permit.orders.filter((order) => order.status === "refund_due");
  const refundFailed = refundOrders.some((order) => order.refundState === "failed" && order.refundedCents < order.amountCents);
  const refundInProgress = refundOrders.some((order) => order.refundState === "pending" && order.refundedCents < order.amountCents);
  const refundComplete = refundOrders.every((order) => order.refundedCents >= order.amountCents);
  const paid = permit.orders.filter((order) => order.status === "paid").reduce((sum, order) => sum + order.amountCents, 0);
  const vehicleDetails = [permit.room && `Room ${permit.room}`, permit.make, permit.color].filter(Boolean).join(" · ");
  const labels = { active: "Active", expiring: "Expiring soon", expired: "Expired", pending: "Payment pending", released: "Payment not completed", cancelled: "Cancelled", refund_due: refundFailed ? "Refund failed" : refundInProgress ? "Refund in progress" : "Refund needs attention", refunded: "Refunded" };
  return <GuestShell>
    <div className="mb-6 flex items-center justify-between gap-3"><h1 className="text-2xl font-semibold tracking-tight">Your parking permit</h1><Badge variant="outline" className={`px-3 py-1 ${active ? state === "expiring" ? "border-amber-200 bg-amber-50 text-warning" : "border-green-200 bg-green-50 text-success" : ""}`}>{labels[state]}</Badge></div>
    <section className="rounded-xl border bg-white p-6 sm:p-7">
      <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">Permit {permit.code}</p><p className="mt-4 break-all text-4xl font-semibold tracking-tight">{permit.plate}</p>
      {vehicleDetails && <p className="mt-2 text-sm text-muted-foreground">{vehicleDetails}</p>}
      {active && <PermitCountdown endsAt={permit.endsAt} serverNow={now.getTime()} reminderMinutes={settings.reminderMinutes} />}
      <dl className="mt-6 space-y-4 border-t pt-5"><div><dt className="text-xs text-muted-foreground">Valid from</dt><dd className="mt-1 text-sm">{formatDateTime(permit.startsAt, settings.timezone)}</dd></div><div><dt className="text-xs text-muted-foreground">Valid until</dt><dd className="mt-1 text-base font-semibold">{formatDateTime(permit.endsAt, settings.timezone)}</dd></div><div className="flex items-center justify-between border-t pt-4"><dt className="text-sm text-muted-foreground">Amount paid</dt><dd className="font-semibold">{formatMoney(paid)}</dd></div></dl>
      {active && search.checkout === "cancelled" && <p role="status" className="mt-5 text-sm leading-6 text-muted-foreground">Extension not paid. Your current permit is unchanged.</p>}
      {state === "active" && <p className="mt-5 text-sm text-success">Your parking is confirmed. Keep this link to view or extend your permit.</p>}
      {state === "expiring" && <p className="mt-5 text-sm text-warning">Your parking expires soon. Extend below if you need more time.</p>}
      {state === "expired" && <p className="mt-5 text-sm text-warning">This permit has expired. Register again if you still need parking.</p>}
      {state === "cancelled" && <p className="mt-5 text-sm text-muted-foreground">This permit was cancelled and is no longer valid. Please contact the front desk with any questions.</p>}
      {state === "released" && <p className="mt-5 text-sm text-muted-foreground">Payment was not completed and your space hold has been released. Register again to arrange parking.</p>}
      {state === "pending" && <p className="mt-5 text-sm leading-6 text-muted-foreground">{search.checkout === "cancelled" ? "You left payment before it was completed. Resume payment while your space is held, or release your space." : "We’re waiting for payment confirmation. Your permit is not yet active."}</p>}
      {refundOrders.length > 0 && <p role="status" className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-warning">{refundFailed ? "Your refund did not go through. Please contact the front desk." : refundInProgress ? "A refund is in progress for a payment that could not be applied to this permit." : refundComplete ? "Refunded to your original payment method." : "This payment could not be applied to your permit. Please contact the front desk about your refund."}</p>}
      {settlementFailed && <p role="status" className="mt-4 text-sm text-muted-foreground">We couldn’t confirm the returned payment yet. Refresh to check again; please avoid paying twice.</p>}
      {(state === "pending" || pendingOrder || settlementFailed) && <RefreshStatus automatic={state === "pending" || pendingOrder} />}
      {pendingOrder && <HoldControls token={token} extension={permit.status === "active"} />}
      {!active && state !== "pending" && <Button asChild variant="outline" className="mt-5 min-h-12 w-full"><Link href="/">Register again</Link></Button>}
    </section>
    {active && !pendingOrder && <section className="mt-6 rounded-xl border bg-white p-5 sm:p-7"><h2 className="text-lg font-semibold">Extend your parking</h2><p className="mb-6 mt-2 text-sm leading-6 text-muted-foreground">Extra time starts at your current expiry. Today’s rates apply.</p><ParkingForm settings={settings} initialNow={now.toISOString()} extension={{ token, endsAt: permit.endsAt }} /></section>}
  </GuestShell>;
}
