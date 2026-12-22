import { expect, test } from "vitest";
import { availableActions } from "@/components/staff/permit-actions-menu";

test.each([
  [{ status: "active", refundableCents: 900 }, ["extend", "refund", "cancel"]],
  [{ status: "active", refundableCents: 0 }, ["extend", "cancel"]],
  [{ status: "pending", refundableCents: 0 }, ["cancel"]],
  [{ status: "cancelled", refundableCents: 900 }, ["refund"]],
  [{ status: "cancelled", refundableCents: 0 }, []],
] as const)("a %o permit offers %o", (permit, actions) => {
  expect(availableActions(permit)).toEqual(actions);
});
