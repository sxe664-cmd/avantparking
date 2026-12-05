import { expect, test, vi } from "vitest";
import { query } from "../../lib/db";
import { sendPermitEmail } from "../../lib/server/email";
import { runNotificationJob } from "../../lib/server/notifications";
import { refundOrder } from "../../lib/server/staff";
import { getStripe } from "../../lib/server/stripe";

vi.mock("../../lib/db", () => ({ query: vi.fn() }));
vi.mock("../../lib/server/email", () => ({ sendPermitEmail: vi.fn() }));
vi.mock("../../lib/server/settings", () => ({ getSettings: async () => ({}) }));
vi.mock("../../lib/server/stripe", () => ({ getStripe: vi.fn() }));

function queueExpiringNotice(minutesUntilExpiry: number) {
  const permitId = "permit-1";
  const expirySeconds = Math.floor(Date.now() / 1000) + minutesUntilExpiry * 60;
  const dedupeKey = `expiring:${permitId}:${expirySeconds}.000000`;
  const permit = {
    id: permitId,
    status: "active",
    endsAt: new Date(expirySeconds * 1000).toISOString(),
    currentDedupeKey: dedupeKey,
  };
  vi.mocked(sendPermitEmail).mockClear();
  const notices = [{ id: "notice-1", permitId, kind: "expiring", dedupeKey }];
  vi.mocked(query).mockImplementation(async (sql) => {
    if (sql.includes("claim_notifications")) return notices.splice(0, 1);
    if (sql.includes("FROM permits")) return [permit];
    if (sql.includes("FROM orders")) return [{ amountCents: 300 }];
    if (sql.includes("enqueue_due_notifications") || sql.includes("finish_notification")) return [];
    throw new Error(`Unexpected query in notification probe: ${sql}`);
  });
}

test("sends a queued expiring notice while the permit is still valid", async () => {
  queueExpiringNotice(1);

  await runNotificationJob();

  expect(sendPermitEmail).toHaveBeenCalledOnce();
});

test("skips a queued expiring notice when the permit has already expired", async () => {
  queueExpiringNotice(-1);

  await runNotificationJob();

  expect(sendPermitEmail).not.toHaveBeenCalled();
});

function mockStripeRefund(providerStatus: "pending" | "succeeded") {
  const refundId = "refund-1";
  const providerId = "re_test_1";
  const refund = { id: refundId, status: "pending", stripeRefundId: null as string | null };
  const create = vi.fn().mockResolvedValue({ id: providerId, status: providerStatus });
  vi.mocked(getStripe).mockReturnValue({ refunds: { create } } as unknown as ReturnType<typeof getStripe>);
  vi.mocked(query).mockImplementation(async (sql, params) => {
    if (sql.includes("SELECT * FROM orders")) return [{ method: "stripe", stripePaymentIntentId: "pi_test_1" }];
    if (sql.includes("request_refund")) return [{ id: refundId }];
    if (sql.includes("finish_refund")) {
      refund.status = String(params?.[1]);
      refund.stripeRefundId = String(params?.[2]);
      return [];
    }
    if (sql.includes("SELECT * FROM refunds")) return [{ ...refund }];
    throw new Error(`Unexpected query in refund probe: ${sql}`);
  });
  return { create, providerId };
}

test("returns the stored provider ID for a succeeded staff card refund", async () => {
  const { create, providerId } = mockStripeRefund("succeeded");

  const refund = await refundOrder("order-1", 300, "Desk correction", "staff-1");

  expect(create).toHaveBeenCalledOnce();
  expect(refund).toMatchObject({ status: "succeeded", stripeRefundId: providerId });
});

test("returns the stored provider ID for a pending staff card refund", async () => {
  const { create, providerId } = mockStripeRefund("pending");

  const refund = await refundOrder("order-1", 300, "Desk correction", "staff-1");

  expect(create).toHaveBeenCalledOnce();
  expect(refund).toMatchObject({ status: "pending", stripeRefundId: providerId });
});
