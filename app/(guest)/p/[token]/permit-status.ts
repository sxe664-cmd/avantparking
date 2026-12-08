import { createHash } from "node:crypto";
import { permitState } from "@/components/guest/permit-state";
import type { GuestPermit } from "@/lib/types";

export function guestPermitStatus(permit: GuestPermit, now: number, reminderMinutes: number) {
  const state = permitState(permit, now, reminderMinutes);
  const pendingOrder = permit.orders.some((order) => order.status === "pending" && order.holdExpiresAt && Date.parse(order.holdExpiresAt) > now);
  const refundOrders = permit.orders.filter((order) => order.status === "refund_due");
  const refundNotice = !refundOrders.length ? null
    : refundOrders.some((order) => order.refundState === "failed" && order.refundedCents < order.amountCents) ? "failed"
    : refundOrders.some((order) => order.refundState === "pending" && order.refundedCents < order.amountCents) ? "pending"
    : refundOrders.every((order) => order.refundedCents >= order.amountCents) ? "complete"
    : "attention";
  const paid = permit.orders.filter((order) => order.status === "paid").reduce((sum, order) => sum + order.amountCents, 0);
  const vehicleDetails = [permit.room && `Room ${permit.room}`, permit.make, permit.color].filter(Boolean).join(" · ");
  const version = createHash("sha256").update(JSON.stringify([
    state, pendingOrder, refundNotice, paid, permit.code, permit.plate, vehicleDetails, permit.startsAt, permit.endsAt,
    pendingOrder && permit.status === "active",
  ])).digest("hex");
  return { state, pendingOrder, refundNotice, paid, vehicleDetails, version } as const;
}
