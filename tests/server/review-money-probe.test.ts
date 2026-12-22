import { expect, test, vi } from "vitest";
import { DB_QUERY_BUDGET_MS, query, useTestProperty as setTestProperty } from "../../lib/db";
import { runCheckoutJob } from "../../lib/server/checkout";
import { sendPermitEmail } from "../../lib/server/email";
import { runNotificationJob } from "../../lib/server/notifications";
import { runRefundJob } from "../../lib/server/refunds";
import { runRecentRefundJob } from "../../lib/server/refund-reconciliation";
import { refundOrder } from "../../lib/server/staff";
import { getStripe, STRIPE_REQUEST_TIMEOUT_MS } from "../../lib/server/stripe";

vi.mock("../../lib/db", async (original) => ({ ...await original<typeof import("../../lib/db")>(), query: vi.fn() }));
vi.mock("../../lib/server/email", () => ({ sendPermitEmail: vi.fn() }));
vi.mock("../../lib/server/settings", () => ({ getSettings: async () => ({}) }));
vi.mock("../../lib/server/stripe", async (original) => ({ ...await original<typeof import("../../lib/server/stripe")>(), getStripe: vi.fn() }));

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

  await runNotificationJob(performance.now() + 60_000);

  expect(sendPermitEmail).toHaveBeenCalledOnce();
});

test("skips a queued expiring notice when the permit has already expired", async () => {
  queueExpiringNotice(-1);

  await runNotificationJob(performance.now() + 60_000);

  expect(sendPermitEmail).not.toHaveBeenCalled();
});

test("cron defers refund pagination until another run can finish it", async () => {
  const deadline = 58_000;
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const refund = { id: "refund-1", amountCents: 300, paymentIntent: "pi_test_1" };
  const remote = { id: "re_test_1", amount: 300, status: "succeeded", metadata: { parking_refund_id: refund.id } };
  const create = vi.fn();
  const nextPage = vi.fn(() => remote);
  const list = vi.fn(async function* () {
    clock.mockReturnValue(deadline - STRIPE_REQUEST_TIMEOUT_MS - DB_QUERY_BUDGET_MS + 1);
    yield { id: "re_other", amount: 100 };
    yield nextPage();
  });
  vi.mocked(getStripe).mockReturnValue({ refunds: { list, create } } as unknown as ReturnType<typeof getStripe>);
  const finished: unknown[][] = [];
  vi.mocked(query).mockImplementation(async (sql, params) => {
    if (sql.includes("UPDATE refunds")) return [refund];
    if (sql.includes("finish_refund")) finished.push(params ?? []);
    return [];
  });

  try {
    await runRefundJob(deadline);
    expect(nextPage).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(finished).toEqual([]);

    clock.mockReturnValue(0);
    list.mockImplementationOnce(async function* () { yield remote; });
    await runRefundJob(deadline);
    expect(finished).toEqual([[refund.id, "succeeded", remote.id]]);
    expect(create).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

function mockStripeRefund(providerStatus: "pending" | "succeeded") {
  setTestProperty(1);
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


test("cron defers checkout reconciliation when its database and Stripe budget cannot fit", async () => {
  vi.mocked(query).mockClear();
  vi.mocked(getStripe).mockClear();
  await runCheckoutJob(performance.now());
  expect(query).not.toHaveBeenCalled();
  expect(getStripe).not.toHaveBeenCalled();
});

test("recent refund discovery defers Stripe requests when its full recording budget cannot fit", async () => {
  vi.mocked(query).mockClear();
  vi.mocked(getStripe).mockClear();
  await runRecentRefundJob(performance.now() + STRIPE_REQUEST_TIMEOUT_MS + 2 * DB_QUERY_BUDGET_MS - 1);
  expect(query).not.toHaveBeenCalled();
  expect(getStripe).not.toHaveBeenCalled();
});

test("recent refund discovery stops before recording exceeds the deadline and continues past a broken refund", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const deadline = 58_000;
  const remote = { id: "re_recent", amount: 100, payment_intent: "pi_local", metadata: {}, status: "succeeded" };
  const list = vi.fn(async function* () { yield remote; yield { ...remote, id: "re_next" }; yield { ...remote, id: "re_deferred" }; });
  vi.mocked(getStripe).mockReturnValue({ refunds: { list } } as unknown as ReturnType<typeof getStripe>);
  const recorded: unknown[][] = [];
  vi.mocked(query).mockImplementation(async (sql, params) => {
    if (sql.includes("SELECT 1 FROM orders")) return [{}];
    if (sql.includes("SELECT r.id")) {
      if (params?.[0] === "re_recent") throw new Error("Broken refund");
      return [];
    }
    recorded.push(params ?? []);
    clock.mockReturnValue(deadline - 2 * DB_QUERY_BUDGET_MS + 1);
    return [];
  });
  try {
    await expect(runRecentRefundJob(deadline)).rejects.toThrow("Recent Stripe refund reconciliation failed");
    expect(recorded).toEqual([["pi_local", "re_next", 100, "succeeded", null]]);
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith({ created: { gte: expect.any(Number) }, limit: 100 });
  } finally {
    clock.mockRestore();
  }
});
