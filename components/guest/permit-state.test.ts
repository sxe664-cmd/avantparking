import { expect, test } from "vitest";
import type { GuestPermit } from "@/lib/types";
import { permitState } from "./permit-state";

const now = Date.parse("2026-12-04T12:00:00Z");
const permit: GuestPermit = {
  id: "permit", code: "AV123", room: "101", plate: "ABC123", make: null, color: null,
  email: "guest@example.com", mode: "hourly", status: "active", source: "online",
  startsAt: "2026-12-04T11:00:00Z", endsAt: "2026-12-04T13:00:00Z",
  createdBy: null, createdAt: "2026-12-04T11:00:00Z", cancelledAt: null, cancelReason: null, orders: [],
};
const order: GuestPermit["orders"][number] = {
  id: "order", permitId: "permit", kind: "initial", method: "stripe", quantity: 1,
  mode: "hourly", unitRateCents: 500, amountCents: 500, previousEndsAt: null,
  newEndsAt: permit.endsAt, status: "pending", holdExpiresAt: "2026-12-04T12:05:00Z",
  stripeSessionId: null, stripePaymentIntentId: null, paidAt: null, createdAt: permit.createdAt, refundedCents: 0,
};

test("active parking becomes expiring and expires at the exact end time", () => {
  expect(permitState(permit, now, 15)).toBe("active");
  expect(permitState(permit, Date.parse("2026-12-04T12:45:00Z"), 15)).toBe("expiring");
  expect(permitState(permit, Date.parse(permit.endsAt), 15)).toBe("expired");
});

test("unpaid parking is pending only while its hold is valid", () => {
  const pending = { ...permit, status: "pending" as const, orders: [order] };
  expect(permitState(pending, now, 15)).toBe("pending");
  expect(permitState(pending, Date.parse(order.holdExpiresAt!), 15)).toBe("released");
  expect(permitState({ ...pending, status: "void" }, now, 15)).toBe("released");
});

test("late payments show refund due without reviving released or cancelled permits", () => {
  const orders = [{ ...order, status: "refund_due" as const }];
  expect(permitState({ ...permit, status: "void", orders }, now, 15)).toBe("refund_due");
  expect(permitState({ ...permit, status: "void", orders: [{ ...orders[0], refundedCents: 500 }] }, now, 15)).toBe("refunded");
  expect(permitState({ ...permit, status: "cancelled", orders }, now, 15)).toBe("cancelled");
  expect(permitState({ ...permit, orders }, now, 15)).toBe("active");
});
