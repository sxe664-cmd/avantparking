import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DB_QUERY_BUDGET_MS, useTestProperty as setTestProperty } from "../../lib/db";
import { runCheckoutJob } from "../../lib/server/checkout";
import { sendPermitEmail } from "../../lib/server/email";
import { runNotificationJob } from "../../lib/server/notifications";
import { runRefundJob } from "../../lib/server/refunds";
import { runRecentRefundJob } from "../../lib/server/refund-reconciliation";
import { refundOrder } from "../../lib/server/staff";
import { getStripe, STRIPE_REQUEST_TIMEOUT_MS } from "../../lib/server/stripe";

import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import * as sqlite from "../../lib/sqlite";
import * as refundRecords from "../../lib/server/refund-records";
import { noticeKey } from "../../lib/server/job-records";
import { flushIncidents } from "../../lib/server/incidents";
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
beforeEach(() => {
  vi.clearAllMocks();
  setTestProperty(1);
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES ('staff-1','staff@example.test',1)");
  sql.query(`INSERT INTO main.permits(id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_at,property_id)
    VALUES ('permit-1','TEST1','TEST1','Test','guest@example.test','hourly','active','manual',at(-3600),at(3600),at(0),1)`);
  sql.query(`INSERT INTO main.orders(id,permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,stripe_payment_intent_id,paid_at,created_at,property_id,terms_version,terms_accepted_at)
    VALUES ('order-1','permit-1','initial','stripe',60,'hourly',300,300,at(3600),'paid','pi_test_1',at(0),at(0),1,'test',at(0))`);
});
afterEach(async () => { await flushIncidents(); vi.restoreAllMocks(); sql.close(); db.stop(); });
vi.mock("../../lib/server/email", () => ({ sendPermitEmail: vi.fn() }));
vi.mock("../../lib/server/settings", () => ({ getSettings: async () => ({}) }));
vi.mock("../../lib/server/stripe", async (original) => ({ ...await original<typeof import("../../lib/server/stripe")>(), getStripe: vi.fn() }));

function queueExpiringNotice(minutesUntilExpiry: number) {
  sql.query("UPDATE main.settings SET notify_expired=0 WHERE property_id=1");
  sql.query("UPDATE main.permits SET ends_at=at($1) WHERE id='permit-1'", [minutesUntilExpiry * 60]);
  const endsAt = sql.query("SELECT ends_at FROM permits WHERE id='permit-1'").rows[0].ends_at;
  sql.query(`INSERT INTO main.notifications(id,permit_id,kind,dedupe_key,next_attempt_at,created_at,property_id)
    VALUES ('notice-1','permit-1','expiring',$1,at(0),at(0),1)`, [noticeKey('expiring', 'permit-1', endsAt)]);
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
  sql.query(`INSERT INTO main.refunds(id,order_id,amount_cents,status,reason,created_at,property_id)
    VALUES ($1,'order-1',300,'pending','Desk correction',at(-300),1)`, [refund.id]);

  try {
    await runRefundJob(deadline);
    expect(nextPage).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(sql.query("SELECT id FROM refunds WHERE stripe_refund_id IS NOT NULL").rows).toEqual([]);

    clock.mockReturnValue(0);
    sql.query("UPDATE main.refunds SET last_stripe_check_at=at(-300)");
    list.mockImplementationOnce(async function* () { yield remote; });
    await runRefundJob(deadline);
    expect(sql.query("SELECT id,status,stripe_refund_id FROM refunds").rows).toEqual([{ id: refund.id, status: "succeeded", stripe_refund_id: remote.id }]);
    expect(create).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

function mockStripeRefund(providerStatus: "pending" | "succeeded") {
  setTestProperty(1);
  const providerId = "re_test_1";
  const create = vi.fn().mockResolvedValue({ id: providerId, status: providerStatus });
  vi.mocked(getStripe).mockReturnValue({ refunds: { create } } as unknown as ReturnType<typeof getStripe>);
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
  const transact = vi.spyOn(sqlite, "transaction");
  vi.mocked(getStripe).mockClear();
  await runCheckoutJob(performance.now());
  expect(transact).not.toHaveBeenCalled();
  expect(getStripe).not.toHaveBeenCalled();
});

test("recent refund discovery defers Stripe requests when its full recording budget cannot fit", async () => {
  const transact = vi.spyOn(sqlite, "transaction");
  vi.mocked(getStripe).mockClear();
  await runRecentRefundJob(performance.now() + STRIPE_REQUEST_TIMEOUT_MS + 2 * DB_QUERY_BUDGET_MS - 1);
  expect(transact).not.toHaveBeenCalled();
  expect(getStripe).not.toHaveBeenCalled();
});

test("recent refund discovery stops before recording exceeds the deadline and continues past a broken refund", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const deadline = 58_000;
  const remote = { id: "re_recent", amount: 100, payment_intent: "pi_local", metadata: {}, status: "succeeded" };
  const list = vi.fn(async function* () { yield remote; yield { ...remote, id: "re_next" }; yield { ...remote, id: "re_deferred" }; });
  vi.mocked(getStripe).mockReturnValue({ refunds: { list } } as unknown as ReturnType<typeof getStripe>);
  sql.query("UPDATE main.orders SET stripe_payment_intent_id='pi_local'");
  const find = refundRecords.findStripeRefund;
  vi.spyOn(refundRecords, "findStripeRefund").mockImplementation((tx, input) => {
    if (input.stripeRefundId === "re_recent") throw new Error("Broken refund");
    return find(tx, input);
  });
  const record = refundRecords.recordExternalRefund;
  vi.spyOn(refundRecords, "recordExternalRefund").mockImplementation((tx, input) => {
    const result = record(tx, input);
    clock.mockReturnValue(deadline - 2 * DB_QUERY_BUDGET_MS + 1);
    return result;
  });
  try {
    await expect(runRecentRefundJob(deadline)).rejects.toThrow("Recent Stripe refund reconciliation failed");
    expect(sql.query("SELECT o.stripe_payment_intent_id,r.stripe_refund_id,r.amount_cents,r.status,r.staff_id FROM refunds r JOIN orders o ON o.id=r.order_id").rows).toEqual([{ stripe_payment_intent_id: "pi_local", stripe_refund_id: "re_next", amount_cents: 100, status: "succeeded", staff_id: null }]);
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith({ created: { gte: expect.any(Number) }, limit: 100 });
  } finally {
    clock.mockRestore();
  }
});
