import type { GuestPermit } from "@/lib/types";

export function permitState(permit: GuestPermit, now: number, reminderMinutes: number) {
  if (permit.status === "cancelled") return "cancelled";
  if (permit.status === "active") {
    const remaining = Date.parse(permit.endsAt) - now;
    return remaining <= 0 ? "expired" : remaining <= reminderMinutes * 60_000 ? "expiring" : "active";
  }
  const refundOrders = permit.orders.filter((order) => order.status === "refund_due");
  if (refundOrders.length) {
    return refundOrders.every((order) => order.refundedCents >= order.amountCents) ? "refunded" : "refund_due";
  }
  if (permit.status === "void") return "released";
  return permit.orders.some((order) => order.status === "pending" && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > now) ? "pending" : "released";
}
