import { TERMS_VERSION } from "../../components/guest/quote-confirmation";
import { definitions, flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import { saveStripeAccount } from "../../lib/server/stripe-account";
import { getStripe } from "../../lib/server/stripe";
import { startFakeSlack } from "../e2e/local-stack";
import { once } from "node:events";
import { createServer } from "node:http";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as runCron } from "@/app/api/cron/route";
import { POST } from "@/app/api/stripe/webhook/route";
import { registerAction } from "@/app/(guest)/actions";
import { useTestProperty, withProperty } from "@/lib/db";
import { transaction } from "@/lib/sqlite";
import * as alertRecords from "@/lib/server/alert-records";
import * as booking from "@/lib/server/booking";
import * as jobRecords from "@/lib/server/job-records";
import { requestRefund } from "@/lib/server/refund-records";
import { getPermitByToken, runCheckoutJob, releaseHold, resumeCheckout, startCheckout, startExtension } from "@/lib/server/checkout";
import { AppError } from "@/lib/server/errors";
import { runRecentRefundJob } from "@/lib/server/refund-reconciliation";
import { runRefundJob } from "@/lib/server/refunds";
import { getSettings, updateSettings } from "@/lib/server/settings";
import { cancelPermit, refundOrder } from "@/lib/server/staff";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import { startFakeSmtp } from "./fake-smtp";

const webhookSecret = "whsec_synthetic_checkout";
const cronSecret = "synthetic-cron";
const signer = new Stripe("sk_test_synthetic_checkout");
const registration = { plate: "TEST-1", make: "Toyota", email: "guest@example.com", mode: "hourly", quantity: 60 } as const;
type SyntheticSession = {
  id: string;
  url: string;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid";
  payment_intent: string;
  amount_total: number;
  metadata: { order_id: string };
  form: URLSearchParams;
};
const sessions = new Map<string, SyntheticSession>();
it("voids checkout and preserves its exception before slow incident delivery completes", async () => {
  const original = new Error("original checkout failure");
  const malformed = Object.assign(new Error("expiry failure"), { stack: 42 });
  const expire = vi.spyOn((await getStripe()).checkout.sessions, "expire").mockRejectedValue(malformed);
  const spy = vi.spyOn(jobRecords, "saveStripeSession").mockImplementation(() => { throw original; });
  slack.state.hang = true;
  const start = performance.now();
  try {
    await expect(startCheckout(registration, TERMS_VERSION)).rejects.toBe(original);
    expect(performance.now() - start).toBeLessThan(800);
    expect(sql.query("SELECT status FROM orders").rows).toEqual([{ status: "void" }]);
  } finally { spy.mockRestore(); expire.mockRestore(); slack.state.hang = false; }
});
const refundCalls: { key?: string; amount: number; paymentIntent: string | null; localId: string | null }[] = [];
type SyntheticRefund = { id: string; status: string; amount: number; payment_intent: string | null; metadata: { parking_refund_id: string | null }; created?: number };
const refundsByKey = new Map<string, SyntheticRefund>();
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
let declineCreation = false;
let declineExpiry = false;
let declineRefundListing = false;
let declineRefundCreation = false;
let loseRefundResponse = false;
let refundStatus = "succeeded";
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;

const fake = createServer(async (request, response) => {
  const send = (status: number, object: object) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(object));
  };
  let body = "";
  for await (const part of request) body += part.toString();
  const form = new URLSearchParams(body);
  // Each secret key is its own Stripe account, as at Stripe.
  if (request.url === "/v1/account") return send(200, { id: `acct_${String(request.headers.authorization).replace(/^Bearer /, "")}`, charges_enabled: true });
  if (request.url?.startsWith("/v1/webhook_endpoints?") && request.method === "GET") return send(200, { object: "list", has_more: false, data: [] });
  if (request.url === "/v1/webhook_endpoints" && request.method === "POST") return send(200, { id: "we_checkout", secret: "whsec_checkout_registered" });
  if (request.url?.startsWith("/v1/webhook_endpoints/") && request.method === "GET") return send(200, { id: "we_checkout", url: "https://parking.example/api/stripe/webhook/sense28", enabled_events: ["account.updated"] });
  if (request.url?.startsWith("/v1/webhook_endpoints/") && request.method === "DELETE") return send(200, { deleted: true });
  if (request.url === "/v1/checkout/sessions" && request.method === "POST") {
    if (declineCreation) return send(400, { error: { type: "invalid_request_error", message: "Synthetic creation failure" } });
    const id = "cs_test_" + String(sessions.size + 1).padStart(24, "0");
    const session: SyntheticSession = {
      id,
      url: "https://checkout.example/" + id,
      status: "open",
      payment_status: "unpaid",
      payment_intent: "pi_" + id,
      amount_total: Number(form.get("line_items[0][price_data][unit_amount]")),
      metadata: { order_id: form.get("metadata[order_id]") ?? "" },
      form,
    };
    sessions.set(id, session);
    return send(200, session);
  }
  const match = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(request.url ?? "");
  if (match) {
    const session = sessions.get(match[1]);
    if (!session) return send(404, { error: { type: "invalid_request_error", code: "resource_missing", message: "Unknown synthetic session" } });
    if (match[2]) {
      if (declineExpiry || session.status !== "open") return send(400, { error: { type: "invalid_request_error", message: "distinctive-guest@example.test PRIVATEPLATE", code: "session_not_open", decline_code: "test_decline" } });
      session.status = "expired";
    }
    return send(200, session);
  }
  if (request.url === "/v1/refunds" && request.method === "POST") {
    if (declineRefundCreation) return send(400, { error: { type: "invalid_request_error", message: "guest@example.com TEST-1" } });
    const key = String(request.headers["idempotency-key"]);
    const amount = Number(form.get("amount"));
    const paymentIntent = form.get("payment_intent");
    const localId = form.get("metadata[parking_refund_id]");
    refundCalls.push({
      key, amount, paymentIntent, localId,
    });
    const refund = refundsByKey.get(key) ?? {
      id: refundsByKey.size === 0 ? "re_synthetic" : `re_synthetic_${refundsByKey.size + 1}`,
      status: refundStatus, amount, payment_intent: paymentIntent, metadata: { parking_refund_id: localId },
    };
    refundsByKey.set(key, refund);
    if (loseRefundResponse) {
      response.destroy();
      return;
    }
    return send(200, refund);
  }
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/v1/refunds" && request.method === "GET") {
    if (declineRefundListing) return send(503, { error: { type: "api_error", message: "Refund listing unavailable" } });
    const data = [...refundsByKey.values()].filter((refund) => (!url.searchParams.has("payment_intent") || refund.payment_intent === url.searchParams.get("payment_intent"))
      && (refund.created ?? Infinity) >= Number(url.searchParams.get("created[gte]") ?? 0));
    return send(200, { object: "list", data, has_more: false, url: url.pathname });
  }
  if (url.pathname.startsWith("/v1/refunds/") && request.method === "GET") {
    const refund = [...refundsByKey.values()].find((item) => item.id === url.pathname.split("/").at(-1));
    if (refund) return send(200, refund);
  }
  return send(404, { error: { type: "invalid_request_error", message: "Unknown synthetic endpoint" } });
});

beforeAll(async () => {
  slack = await startFakeSlack();
  vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const address = fake.address();
  if (!address || typeof address === "string") throw new Error("Synthetic HTTP server did not open a TCP port.");
  const base = "http://127.0.0.1:" + address.port;
  useTestProperty(1);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "synthetic-permit-signing-key");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_synthetic_checkout");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", webhookSecret);
  vi.stubEnv("CRON_SECRET", cronSecret);
  vi.stubEnv("STRIPE_API_BASE", base);
  smtp = await startFakeSmtp();
}, 120_000);

afterAll(async () => {
  if (fake.listening) await new Promise<void>((resolve) => fake.close(() => resolve()));
  await slack?.stop();
  await smtp?.stop();
  vi.unstubAllEnvs();
}, 30_000);

beforeEach(async () => {
  db = startDatabase();
  sql = openSql(db.file);
  resetIncidentLimits();
  slack.messages.length = 0;
  sessions.clear();
  refundCalls.length = 0;
  refundsByKey.clear();
  smtp.messages.length = 0;
  declineCreation = false;
  declineExpiry = false;
  declineRefundListing = false;
  declineRefundCreation = false;
  loseRefundResponse = false;
  refundStatus = "succeeded";
  sql.query("UPDATE main.properties SET name='Avant Parking' WHERE id=1");
  sql.query(`UPDATE main.settings SET capacity=20,hourly_rate_cents=300,overnight_enabled=1,
    overnight_durations='[1,2,3,4,5,7]',notify_expiring=0,notify_expired=0 WHERE property_id=1`);
  sql.query("INSERT INTO main.staff(user_id,email,property_id) VALUES($1,'staff@example.com',1)", [staffId]);
  await saveStripeAccount({ secretKey: "sk_test_synthetic_checkout" }, staffId);
  await flushIncidents();
  slack.messages.length = 0;
  smtp.messages.length = 0;
});

afterEach(async () => {
  await flushIncidents();
  sql?.close();
  db?.stop();
});

async function open(plate: string = registration.plate) {
  const { url } = await startCheckout({ ...registration, plate }, TERMS_VERSION);
  const session = [...sessions.values()].find((item) => item.url === url);
  if (!session) throw new Error("No synthetic session for returned URL.");
  const token = new URL(session.form.get("cancel_url") ?? "").pathname.split("/").at(-1)!;
  return { session, token };
}

function markPaid(session: SyntheticSession) {
  session.status = "complete";
  session.payment_status = "paid";
}

describe.each(["initial", "extension"] as const)("five-minute %s checkout hold", (kind) => {
  async function checkout() {
    if (kind === "initial") return (await open()).session;
    const { token } = await paidOrder();
    const { url } = await startExtension(token, 60, "hourly");
    return [...sessions.values()].find(session => session.url === url)!;
  }

  it("holds the space for five minutes while keeping Stripe's supported expiry", async () => {
    const before = Date.now();
    const session = await checkout();
    const after = Date.now();
    const { rows: [order] } = sql.query("SELECT hold_expires_at FROM orders WHERE id=$1", [session.metadata.order_id]);
    expect(Date.parse(order.hold_expires_at)).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(Date.parse(order.hold_expires_at)).toBeLessThanOrEqual(after + 5 * 60_000);
    expect(Number(session.form.get("expires_at"))).toBeGreaterThanOrEqual(Math.floor(before / 1000) + 31 * 60);
    expect(Number(session.form.get("expires_at"))).toBeLessThanOrEqual(Math.ceil(after / 1000) + 31 * 60);
  });

  it("expires a lapsed hold despite a recent Stripe check before the lapse", async () => {
    const session = await checkout();
    sql.query(`UPDATE main.orders SET hold_expires_at=at(-10),
      last_stripe_check_at=at(-20) WHERE property_id=1 AND id=$1`, [session.metadata.order_id]);
    await runCheckoutJob(performance.now() + 120_000);
    expect(session.status).toBe("expired");
    const { rows: [order] } = sql.query("SELECT status,stripe_session_closed_at FROM orders WHERE id=$1", [session.metadata.order_id]);
    expect(order.status).toBe("void");
    expect(order.stripe_session_closed_at).not.toBeNull();
  });

  it("keeps a still-held pending checkout open", async () => {
    const session = await checkout();
    sql.query("UPDATE main.orders SET last_stripe_check_at=at(-180) WHERE property_id=1 AND id=$1", [session.metadata.order_id]);
    await runCheckoutJob(performance.now() + 120_000);
    expect(session.status).toBe("open");
    const { rows: [order] } = sql.query("SELECT status,last_stripe_check_at FROM orders WHERE id=$1", [session.metadata.order_id]);
    expect(order.status).toBe("pending");
    expect(Date.parse(order.last_stripe_check_at)).toBeGreaterThan(Date.now() - 60_000);
  });
});

it("does not acknowledge a paid checkout that no property recognizes, so Stripe retries", async () => {
  const unknown = { id: "cs_test_unknown_property_checkout", status: "complete", payment_status: "paid",
    metadata: { order_id: "00000000-0000-4000-8000-00000000abcd" } };
  expect((await deliver(unknown)).status).toBe(500);
});

it("refuses repeat guest payment with guidance to extend the existing permit", async () => {
  const { session, token } = await open();
  markPaid(session);
  expect((await deliver(session)).status).toBe(200);
  await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({
    code: "already_has_parking",
    message: "This car already has parking. Add time from your parking permit on this phone or the link in your confirmation email, or ask the front desk.",
  });
  expect(sessions.size).toBe(1);
  expect(sql.query('SELECT count(*) n FROM permits').rows[0].n).toBe(1);
  expect(sql.query('SELECT count(*) n FROM orders').rows[0].n).toBe(1);
  expect(transaction(booking.occupiedCount)).toBe(1);
  await expect(startExtension(token, 60, "hourly")).resolves.toHaveProperty("url");
});

it("books a guest without a phone number, room or vehicle color", async () => {
  const { token } = await open();
  const permit = await getPermitByToken(token);
  const { rows } = sql.query<Record<string, unknown>>("SELECT * FROM permits WHERE id=$1", [permit!.id]);
  expect(rows.map(row => Object.keys(row).filter(key => ["phone", "room", "color"].includes(key)))).toEqual([[]]);
});

it("settles a replaced paid checkout before refusing a second payment in a one-space lot", async () => {
  sql.query('UPDATE main.settings SET capacity=1 WHERE property_id=1');
  const { session, token } = await open();
  markPaid(session);
  await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({ code: 'already_has_parking' });
  expect(sessions.size).toBe(1);
  expect(refundCalls).toHaveLength(0);
  expect(await getPermitByToken(token)).toMatchObject({ status: 'active', orders: [{ status: 'paid' }] });
  expect(sql.query("SELECT count(*) n FROM orders WHERE status='pending'").rows[0].n).toBe(0);
  expect((await deliver(session)).status).toBe(200);
  expect(transaction(booking.occupiedCount)).toBe(1);
});

it("does not claim parking when a replaced paid checkout needs a refund", async () => {
  const { session, token } = await open();
  const permit = await getPermitByToken(token);
  sql.query("UPDATE main.permits SET starts_at=at(-7200),ends_at=at(-3600) WHERE property_id=1 AND id=$1", [permit!.id]);
  sql.query("UPDATE main.orders SET new_ends_at=at(-3600) WHERE property_id=1 AND id=$1", [session.metadata.order_id]);
  markPaid(session);
  await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({ code: 'checkout_replaced' });
  expect(sessions.size).toBe(1);
  expect(refundCalls).toHaveLength(1);
  expect(await getPermitByToken(token)).toMatchObject({ status: 'void', orders: [{ status: 'refund_due' }] });
});

it.each(['open', 'complete'] as const)("still opens replacement when expiry fails and the old session is %s and unpaid", async (status) => {
  const { session, token } = await open();
  session.status = status;
  declineExpiry = true;
  await expect(startCheckout(registration, TERMS_VERSION)).resolves.toHaveProperty('url');
  expect(sessions.size).toBe(2);
  expect(refundCalls).toHaveLength(0);
  expect(await getPermitByToken(token)).toMatchObject({ status: 'void', orders: [{ status: 'void' }] });
});

function deliver(object: { id: string; status?: string }, options?: { valid?: boolean; type?: string }) {
  const payload = JSON.stringify({
    id: "evt_" + object.id,
    type: options?.type ?? "checkout.session.completed",
    data: { object },
  }, null, 2);
  const signature = signer.webhooks.generateTestHeaderString({
    payload,
    secret: options?.valid === false ? "whsec_wrong_synthetic_secret" : webhookSecret,
  });
  return POST(new Request("http://localhost/api/stripe/webhook", {
    method: "POST", body: payload, headers: { "stripe-signature": signature },
  }));
}

async function runScheduledJob() {
  const response = await runCron(new Request("http://localhost/api/cron", {
    method: "POST", headers: { authorization: `Bearer ${cronSecret}` },
  }));
  expect(response.status).toBe(200);
}

const staffId = "00000000-0000-4000-8000-000000000001";

async function paidOrder() {
  const opened = await open();
  markPaid(opened.session);
  expect((await deliver(opened.session)).status).toBe(200);
  return opened;
}

async function expectPending(token: string) {
  const permit = await getPermitByToken(token);
  expect(permit).toMatchObject({ status: "pending", orders: [{ status: "pending" }] });
  expect(sql.query("SELECT id FROM notifications").rows.length).toBe(0);
  expect(smtp.messages).toEqual([]);
}

describe("synthetic checkout against SQLite", () => {
  it("rejects a bad signature without activating a paid session", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session, { valid: false })).status).toBe(400);
    await expectPending(token);
  });

  it("activates once and sends one confirmation on duplicate delivery", async () => {
    const { session, token } = await open();
    expect(session.form.get("allowed_payment_method_types[0]")).toBe("card");
    expect(session.form.get("wallet_options[link][display]")).toBe("never");
    expect(session.form.get("client_reference_id")).toBe(session.metadata.order_id);
    expect(session.form.get("metadata[property]")).toBe("1");
    expect(session.form.get("line_items[0][price_data][product_data][name]")).toBe("Avant Parking");
    expect(session.form.get("line_items[0][price_data][product_data][description]")).toMatch(/^Valid until /);
    expect((await resumeCheckout(token)).url).toBe(session.url);
    expect(await getPermitByToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeNull();
    markPaid(session);
    const replies = await Promise.all([deliver(session), deliver(session)]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(await getPermitByToken(token)).toMatchObject({
      status: "active", plate: "TEST1", make: "Toyota",
      orders: [{ status: "paid", stripeSessionId: session.id, amountCents: 300 }],
    });
    const key = "confirmation:" + session.metadata.order_id;
    expect(sql.query("SELECT dedupe_key FROM notifications").rows).toEqual([{ dedupe_key: key }]);
    expect(smtp.messages.map((message) => message.subject)).toEqual(["Parking confirmed"]);
  });

  it.each([
    ["Avant pArKiNg", "Avant pArKiNg"],
    ["Avant Hotel", "Avant Hotel parking"],
  ])("names the Checkout line item for %s", async (propertyName, expectedName) => {
    sql.query("UPDATE main.properties SET name=$1 WHERE id=1", [propertyName]);
    const { session } = await open();
    expect(session.form.get("line_items[0][price_data][product_data][name]")).toBe(expectedName);
  });

  it("never activates an unpaid session", async () => {
    const { session, token } = await open();
    expect((await deliver(session)).status).toBe(500);
    await expectPending(token);
  });

  it("rejects an amount mismatch and leaves the order pending", async () => {
    const { session, token } = await open();
    markPaid(session);
    session.amount_total -= 1;
    expect((await deliver(session)).status).toBe(500);
    await expectPending(token);
  });

  it("refunds a late payment exactly once after replaying an interrupted settlement with a full lot", async () => {
    refundStatus = "pending";
    sql.query("UPDATE main.settings SET capacity=1 WHERE property_id=1");
    const { session, token } = await open();
    const orderId = session.metadata.order_id;
    sql.query("UPDATE main.orders SET hold_expires_at=at(-60) WHERE property_id=1 AND id=$1", [orderId]);
    transaction(tx => booking.voidOrder(tx, orderId));
    await open("FULL-2");
    markPaid(session);
    const outcome = transaction(tx => booking.settleOrder(tx, {
      orderId, sessionId: session.id, paymentIntentId: session.payment_intent, amountCents: session.amount_total,
    }));
    expect(outcome).toBe("refund_due");
    expect(refundCalls).toEqual([]);

    expect((await deliver(session)).status).toBe(200);
    expect((await deliver(session)).status).toBe(200);
    expect(await getPermitByToken(token)).toMatchObject({ status: "void", orders: [{ status: "refund_due", refundedCents: 0 }] });
    const { rows: refunds } = sql.query("SELECT id, amount_cents, status, stripe_refund_id, staff_id FROM refunds");
    expect(refunds).toEqual([{
      id: expect.any(String), amount_cents: 300, status: "pending", stripe_refund_id: "re_synthetic", staff_id: null,
    }]);
    expect(refundCalls).toEqual([{
      key: "auto-refund:" + refunds[0].id, amount: 300, paymentIntent: session.payment_intent, localId: refunds[0].id,
    }]);
    const refund = { id: "re_synthetic", status: "succeeded" };
    expect((await deliver(refund, { type: "refund.updated" })).status).toBe(200);
    expect((await deliver(refund, { type: "charge.refund.updated" })).status).toBe(200);
    expect((await deliver({ ...refund, status: "pending" }, { type: "refund.updated" })).status).toBe(200);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 300 }] });
    expect((await deliver(session)).status).toBe(200);
    expect(refundCalls).toHaveLength(1);
    expect(smtp.messages).toEqual([]);
  });

  it("reconciles a failed refund event before the create response saves the Stripe ID", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session)).status).toBe(200);
    const id = transaction(tx => requestRefund(tx, {
      orderId: session.metadata.order_id, amountCents: 300, reason: "Desk correction", staffId: null,
    }));
    const refund = {
      id: "re_failed", status: "pending", amount: 300, payment_intent: session.payment_intent,
      metadata: { parking_refund_id: id },
    };
    expect((await deliver(refund, { type: "refund.created" })).status).toBe(200);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0, refundState: "pending" }] });
    expect((await deliver({ ...refund, status: "failed" }, { type: "refund.failed" })).status).toBe(200);
    expect((await deliver({ ...refund, status: "succeeded" }, { type: "refund.updated" })).status).toBe(200);
    expect(sql.query("SELECT status,stripe_refund_id FROM refunds WHERE id=$1", [id]).rows)
      .toEqual([{ status: "failed", stripe_refund_id: "re_failed" }]);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0 }] });
  });

  it("recovers a staff reservation interrupted before calling Stripe exactly once", async () => {
    const { session, token } = await paidOrder();
    const id = transaction(tx => requestRefund(tx, {
      orderId: session.metadata.order_id, amountCents: 300, reason: "Interrupted refund", staffId: staffId,
    }));
    sql.query("UPDATE main.refunds SET created_at=at(-180) WHERE property_id=1 AND id=$1", [id]);

    await Promise.all([runScheduledJob(), runScheduledJob()]);
    await runScheduledJob();

    expect(refundCalls).toEqual([{ key: id, localId: id, amount: 300, paymentIntent: session.payment_intent }]);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 300, refundState: "succeeded" }] });
  });

  it("finds a refund by metadata after a lost response even after the idempotency window", async () => {
    const { session, token } = await paidOrder();
    loseRefundResponse = true;
    await expect(refundOrder(session.metadata.order_id, 300, "Lost Stripe response", staffId)).rejects.toThrow("could not be confirmed");
    loseRefundResponse = false;
    const attemptsBeforeRecovery = refundCalls.length;
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0, refundState: "pending" }] });
    sql.query("UPDATE main.refunds SET created_at=at(-90000) WHERE property_id=1");

    await runScheduledJob();
    await runScheduledJob();

    expect(refundCalls).toHaveLength(attemptsBeforeRecovery);
    expect(refundsByKey.size).toBe(1);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 300, refundState: "succeeded" }] });
  });

  it.each(["succeeded", "failed"])("retries an automatic refund with a fresh key when the retry status is %s", async (retryStatus) => {
    const { session, token } = await open();
    const permit = await getPermitByToken(token);
    await cancelPermit(permit!.id, "Guest checked out", staffId);
    markPaid(session);
    refundStatus = "pending";
    expect((await deliver(session)).status).toBe(200);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ status: "refund_due", refundState: "pending" }] });

    const [first] = refundsByKey.values();
    first.status = "failed";
    if (retryStatus === "failed") {
      expect((await deliver(first, { type: "refund.failed" })).status).toBe(200);
      expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0, refundState: "failed" }] });
    } else {
      sql.query("UPDATE main.refunds SET created_at=at(-180) WHERE property_id=1");
    }
    refundStatus = retryStatus;
    await runScheduledJob();
    await runScheduledJob();
    await runScheduledJob();
    expect((await deliver(session)).status).toBe(200);

    const succeeded = retryStatus === "succeeded";
    expect(refundCalls).toHaveLength(succeeded ? 2 : 3);
    expect(new Set(refundCalls.map((call) => call.key)).size).toBe(refundCalls.length);
    expect(refundCalls.map((call) => call.key)).toEqual(refundCalls.map((call) => `auto-refund:${call.localId}`));
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: succeeded ? 300 : 0, refundState: retryStatus }] });
  });

  it("settles an already paid session when release loses the race", async () => {
    const { session, token } = await open();
    markPaid(session);
    await releaseHold(token);
    expect(await getPermitByToken(token)).toMatchObject({ status: "active", orders: [{ status: "paid" }] });
  });

  it("expires an open session before releasing the hold", async () => {
    const { session, token } = await open();
    await releaseHold(token);
    expect(session.status).toBe("expired");
    expect(await getPermitByToken(token)).toMatchObject({ status: "void", orders: [{ status: "void" }] });
  });

  it("expires replaced checkout and voids the current hold on the signed expiry event", async () => {
    const replaced = await open();
    const current = await open();
    expect(replaced.session.status).toBe("expired");
    expect(await getPermitByToken(replaced.token)).toMatchObject({ status: "void" });
    current.session.status = "expired";
    expect((await deliver(current.session, { type: "checkout.session.expired" })).status).toBe(200);
    expect(await getPermitByToken(current.token)).toMatchObject({ status: "void", orders: [{ status: "void" }] });
  });

  it("voids a hold when Stripe session creation fails", async () => {
    declineCreation = true;
    await expect(startCheckout(registration, TERMS_VERSION)).rejects.toThrow("Synthetic creation failure");
    expect(sql.query("SELECT status FROM orders").rows).toEqual([{ status: "void" }]);
    expect(sql.query("SELECT status FROM permits").rows).toEqual([{ status: "void" }]);
  });

  it("prices extensions at the current rate and accepts settings for a disabled mode with no durations", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session)).status).toBe(200);
    const before = await getPermitByToken(token);
    const settings = await getSettings();
    expect(await updateSettings({ ...settings, hourlyRateCents: 475, overnightEnabled: false, overnightDurations: [] }, "synthetic"))
      .toMatchObject({ hourlyRateCents: 475, overnightEnabled: false, overnightDurations: [], timezone: settings.timezone });
    const result = await startExtension(token, 75, "hourly");
    const extension = [...sessions.values()].find((item) => item.url === result.url)!;
    expect(extension.form.get("wallet_options[link][display]")).toBe("never");
    expect(extension.form.get("line_items[0][price_data][product_data][name]")).toBe("Avant Parking");
    expect(extension.amount_total).toBe(594);
    markPaid(extension);
    expect((await deliver(extension)).status).toBe(200);
    const after = await getPermitByToken(token);
    expect(Date.parse(after!.endsAt) - Date.parse(before!.endsAt)).toBe(4_500_000);
    expect(after!.orders.find((order) => order.kind === "extension")).toMatchObject({ quantity: 75, unitRateCents: 475, amountCents: 594 });
    expect(after!.orders.find((order) => order.kind === "initial")?.amountCents).toBe(300);
  });
});


it("cron discovers a paid checkout without webhook or return", async () => {
  const { session, token } = await open();
  markPaid(session);
  sql.query("UPDATE main.orders SET created_at=at(-180) WHERE property_id=1");
  await runScheduledJob();
  expect(await getPermitByToken(token)).toMatchObject({ status: "active", orders: [{ status: "paid" }] });
});

it("cron closes expired and void open sessions and isolates a broken order", async () => {
  const bad = await open("BAD1");
  const expired = await open("EXPIRED1");
  expired.session.status = "expired";
  const cancelled = await open("CANCEL1");
  transaction(tx => booking.voidOrder(tx, cancelled.session.metadata.order_id));
  sessions.delete(bad.session.id);
  sql.query("UPDATE main.orders SET created_at=at(-180) WHERE property_id=1");
  await runCron(new Request("http://localhost/api/cron", { method: "POST", headers: { authorization: `Bearer ${cronSecret}` } }));
  expect(cancelled.session.status).toBe("expired");
  expect(await getPermitByToken(expired.token)).toMatchObject({ orders: [{ status: "void" }] });
  const { rows } = sql.query("SELECT stripe_session_closed_at FROM orders WHERE id IN ($1,$2)", [expired.session.metadata.order_id, cancelled.session.metadata.order_id]);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.stripe_session_closed_at !== null)).toBe(true);
});

it("settles a paid replaced extension before allowing another payment", async () => {
  const { token } = await paidOrder();
  const before = await getPermitByToken(token);
  const { url: expiredUrl } = await startExtension(token, 60, "hourly");
  const expired = [...sessions.values()].find(session => session.url === expiredUrl)!;
  expired.status = "expired";
  const { url } = await startExtension(token, 60, "hourly");
  const extension = [...sessions.values()].find(session => session.url === url)!;
  markPaid(extension);
  await expect(startExtension(token, 60, "hourly")).rejects.toMatchObject({ code: "already_extended" });
  expect(sessions.size).toBe(3);
  const after = await getPermitByToken(token);
  expect(Date.parse(after!.endsAt)-Date.parse(before!.endsAt)).toBe(3_600_000);
});

it("blocks a concurrent extension retry while settling a replaced payment", async () => {
  const { token } = await paidOrder();
  const before = await getPermitByToken(token);
  const { url } = await startExtension(token, 60, "hourly");
  const extension = [...sessions.values()].find(session => session.url === url)!;
  markPaid(extension);

  let retryResult: unknown;
  let startedRetry = false;
  const stripeSessions = (await getStripe()).checkout.sessions;
  const retrieve = stripeSessions.retrieve.bind(stripeSessions);
  const settlement = vi.spyOn(stripeSessions, "retrieve").mockImplementation(async id => {
    const session = await retrieve(id);
    if (!startedRetry && id === extension.id) {
      startedRetry = true;
      // Retry after Stripe has returned the paid session, before the permit end time changes.
      retryResult = await startExtension(token, 60, "hourly").catch((error: unknown) => error);
    }
    return session;
  });
  try {
    await expect(startExtension(token, 60, "hourly")).rejects.toMatchObject({ code: "already_extended" });
  } finally {
    settlement.mockRestore();
  }

  expect(sessions.size).toBe(2);
  expect(retryResult).toBeInstanceOf(AppError);
  expect(retryResult).toMatchObject({ code: "already_extended" });
  const after = await getPermitByToken(token);
  expect(Date.parse(after!.endsAt) - Date.parse(before!.endsAt)).toBe(3_600_000);
  expect(after!.orders.filter(order => order.kind === "extension").map(order => order.status).sort()).toEqual(["paid", "void", "void"]);
});

it("recovers a paid replaced extension after a retry fails to settle it", async () => {
  const { token } = await paidOrder();
  const before = await getPermitByToken(token);
  const { url } = await startExtension(token, 60, "hourly");
  const extension = [...sessions.values()].find(session => session.url === url)!;
  markPaid(extension);

  const failure = new Error("Synthetic settlement failure");
  const settlement = vi.spyOn(booking, "settleOrder").mockImplementationOnce(() => { throw failure; });
  try {
    await expect(startExtension(token, 60, "hourly")).rejects.toBe(failure);
  } finally {
    settlement.mockRestore();
  }

  const interrupted = await getPermitByToken(token);
  expect(interrupted!.endsAt).toBe(before!.endsAt);
  expect(interrupted!.orders.filter(order => order.kind === "extension").map(order => order.status)).toEqual(["void", "void"]);

  const retryResult = await startExtension(token, 60, "hourly").catch((error: unknown) => error);
  expect(sessions.size).toBe(2);
  expect(retryResult).toBeInstanceOf(AppError);
  expect(retryResult).toMatchObject({ code: "already_extended" });
  const after = await getPermitByToken(token);
  expect(Date.parse(after!.endsAt) - Date.parse(before!.endsAt)).toBe(3_600_000);
  expect(after!.orders.filter(order => order.kind === "extension" && order.status === "paid")).toHaveLength(1);
});

it("ignores unrelated checkout webhooks but fails for an unknown local order", async () => {
  const { session } = await open();
  markPaid(session);
  session.metadata.order_id = "";
  expect((await deliver(session)).status).toBe(200);
  session.metadata.order_id = "00000000-0000-4000-8000-000000000099";
  expect((await deliver(session)).status).toBe(500);
});

it("records Dashboard refunds once across created updated failed and stale events", async () => {
  const { session, token } = await paidOrder();
  const refund = { id: "re_dashboard", amount: 100, payment_intent: session.payment_intent, metadata: {}, status: "pending" };
  expect((await deliver(refund, { type: "refund.created" })).status).toBe(200);
  expect((await deliver({ ...refund, status: "succeeded" }, { type: "refund.updated" })).status).toBe(200);
  expect((await deliver(refund, { type: "refund.created" })).status).toBe(200);
  const failed = { ...refund, id: "re_dashboard_failed", status: "failed" };
  expect((await deliver(failed, { type: "refund.failed" })).status).toBe(200);
  expect((await deliver(failed, { type: "refund.updated" })).status).toBe(200);
  expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 100 }] });
  const { rows } = sql.query("SELECT amount_cents,status,reason,staff_id FROM refunds ORDER BY stripe_refund_id");
  expect(rows).toEqual([
    { amount_cents: 100, status: "succeeded", reason: "Refunded in Stripe", staff_id: null },
    { amount_cents: 100, status: "failed", reason: "Refunded in Stripe", staff_id: null },
  ]);
  await expect(refundOrder(session.metadata.order_id, 201, "Too much", staffId)).rejects.toThrow();
});


it("cron refunds a cancelled paid checkout without webhook or return exactly once", async () => {
  const { session, token } = await open();
  const permit = await getPermitByToken(token);
  await cancelPermit(permit!.id, "Cancelled at desk", staffId);
  markPaid(session);
  sql.query("UPDATE main.orders SET created_at=at(-180) WHERE property_id=1");
  await Promise.all([runScheduledJob(), runScheduledJob()]);
  await runScheduledJob();
  expect(refundCalls.length).toBeGreaterThan(0);
  expect(new Set(refundCalls.map(call => call.key)).size).toBe(1);
  expect(refundsByKey.size).toBe(1);
  expect(sql.query("SELECT count(*) AS n FROM refunds").rows).toEqual([{ n: 1 }]);
  expect(await getPermitByToken(token)).toMatchObject({ status: "cancelled", orders: [{ status: "refund_due", refundedCents: 300 }] });
});

it("alerts once for each Stripe refund creation refused with HTTP 400", async () => {
  const { session } = await paidOrder();
  const orderId = session.metadata.order_id;
  declineRefundCreation = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(refundOrder(orderId, 100, "Guest refund", staffId)).rejects.toMatchObject({
      code: "refund_pending",
      message: "Refund could not be confirmed. Check its status before retrying.",
    });
    await flushIncidents();
  }
  const { rows: refunds } = sql.query("SELECT id, status, stripe_refund_id FROM refunds WHERE order_id=$1", [orderId]);
  expect(refunds).toHaveLength(2);
  const alerts = slack.messages.filter(message => message.text.includes(definitions.refund_failed.title));
  expect(alerts).toHaveLength(2);
  for (const refund of refunds) {
    expect(refund).toMatchObject({ status: "failed", stripe_refund_id: null });
    const related = alerts.filter(message => message.text.includes(refund.id));
    expect(related).toHaveLength(1);
    expect(related[0].text).toContain("Avant Parking");
    expect(related[0].text).toContain("propertyId=1");
    expect(related[0].text).toContain(orderId);
    expect(related[0].text).not.toContain(registration.email);
    expect(related[0].text).not.toContain(registration.plate);
  }
});

it("alerts on a refused refund even if a subsequent order lookup fails", async () => {
  const { session } = await paidOrder();
  declineRefundCreation = true;
  const fault = vi.spyOn(alertRecords, "refundAlertStatus").mockImplementation(() => { throw new Error("Database lookup interrupted"); });
  try {
    await expect(refundOrder(session.metadata.order_id, 100, "Guest refund", staffId)).rejects.toMatchObject({ code: "refund_pending" });
    await flushIncidents();
  } finally { fault.mockRestore(); }
  const { rows: [refund] } = sql.query("SELECT id,status FROM refunds");
  expect(refund.status).toBe("failed");
  const alerts = () => slack.messages.filter(message => message.text.includes(refund.id) && message.text.includes(definitions.refund_failed.title));
  expect(alerts()).toHaveLength(1);
  await runScheduledJob();
  await flushIncidents();
  expect(alerts()).toHaveLength(1);
});

it.each(["pending", "succeeded", "failed"])("alerts once when an app refund created as %s fails", async initialStatus => {
  const { session } = await paidOrder();
  refundStatus = initialStatus;
  const local = await refundOrder(session.metadata.order_id, 100, "Guest refund", staffId);
  const [remote] = refundsByKey.values();
  remote.status = "failed";
  expect((await deliver(remote, { type: "refund.failed" })).status).toBe(200);
  await flushIncidents();
  expect(sql.query("SELECT status FROM refunds WHERE id=$1", [local.id]).rows).toEqual([{ status: "failed" }]);
  const alerts = () => slack.messages.filter(message => message.text.includes(local.id) && message.text.includes(definitions.refund_failed.title));
  expect(alerts()).toHaveLength(1);
  refundStatus = "succeeded";
  await refundOrder(session.metadata.order_id, 100, "Replacement refund", staffId);
  for (let attempt = 0; attempt < 3; attempt++) {
    sql.query("UPDATE main.incident_alert_limits SET last_posted_at=at(-1860) WHERE property_id=1");
    resetIncidentLimits();
    await runRecentRefundJob(performance.now() + 58_000);
    await runScheduledJob();
    await flushIncidents();
  }
  expect(alerts()).toHaveLength(1);
});

it("retries a refund alert after its first database claim fails", async () => {
  const { session } = await paidOrder();
  declineRefundCreation = true;
  const fault = vi.spyOn(alertRecords, "claimAlertSlot").mockImplementation(() => { throw new Error("Database claim interrupted"); });
  try {
    await expect(refundOrder(session.metadata.order_id, 100, "Guest refund", staffId)).rejects.toMatchObject({ code: "refund_pending" });
    await flushIncidents();
  } finally { fault.mockRestore(); }
  const { rows: [refund] } = sql.query("SELECT id,status FROM refunds");
  expect(refund.status).toBe("failed");
  const alerts = () => slack.messages.filter(message => message.text.includes(refund.id) && message.text.includes(definitions.refund_failed.title));
  expect(alerts()).toHaveLength(0);
  await runScheduledJob();
  await flushIncidents();
  expect(alerts()).toHaveLength(1);
  await runScheduledJob();
  await flushIncidents();
  expect(alerts()).toHaveLength(1);
});

it("does not repost a delivered refund alert when saving its receipt is interrupted", async () => {
  const { session } = await paidOrder();
  declineRefundCreation = true;
  const fault = vi.spyOn(alertRecords, "markAlertDelivered").mockImplementation(() => { throw new Error("Database receipt interrupted"); });
  try {
    await expect(refundOrder(session.metadata.order_id, 100, "Guest refund", staffId)).rejects.toMatchObject({ code: "refund_pending" });
    await flushIncidents();
  } finally { fault.mockRestore(); }
  const { rows: [refund] } = sql.query("SELECT id FROM refunds");
  const alerts = () => slack.messages.filter(message => message.text.includes(refund.id) && message.text.includes(definitions.refund_failed.title));
  expect(alerts()).toHaveLength(1);
  sql.query("UPDATE main.incident_alert_limits SET last_posted_at=at(-1860) WHERE property_id=1");
  await runScheduledJob();
  await flushIncidents();
  expect(alerts()).toHaveLength(1);
  expect(sql.query("SELECT delivered_at FROM incident_alert_limits WHERE kind='refund_failed'").rows[0].delivered_at).not.toBeNull();
});

it.each(["failed", "canceled"])("alerts when a Stripe Dashboard refund is %s", async status => {
  const { session } = await paidOrder();
  const remoteId = "re_123456789012345678901234";
  const refund = { id: remoteId, amount: 100, payment_intent: session.payment_intent, metadata: {}, status };
  const { rows: [property] } = sql.query("SELECT name FROM properties");
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await deliver(refund, { type: "refund.updated" })).status).toBe(200);
    await flushIncidents();
  }
  const { rows: [local] } = sql.query("SELECT id,order_id FROM refunds WHERE stripe_refund_id=$1", [remoteId]);
  const alerts = slack.messages.filter(message => message.text.includes(definitions.refund_failed.title));
  expect(alerts).toHaveLength(1);
  expect(alerts[0].text).toContain(property.name);
  expect(alerts[0].text).toContain(local.id);
  expect(alerts[0].text).toContain(local.order_id);
  expect(alerts[0].text).toContain(remoteId);
});

it("concurrent Dashboard refund deliveries record one refund", async () => {
  const { session, token } = await paidOrder();
  const refund = { id: "re_dashboard_race", amount: 100, payment_intent: session.payment_intent, metadata: {}, status: "succeeded" };
  const replies = await Promise.all([deliver(refund, { type: "refund.created" }), deliver(refund, { type: "refund.updated" })]);
  expect(replies.map(reply => reply.status)).toEqual([200, 200]);
  expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 100 }] });
  expect(sql.query("SELECT count(*) AS n FROM refunds").rows).toEqual([{ n: 1 }]);
});

it("cron discovers Dashboard refunds without webhooks and ignores unrelated or in-flight app refunds", async () => {
  const { session, token } = await paidOrder();
  const id = transaction(tx => requestRefund(tx, {
    orderId: session.metadata.order_id, amountCents: 100, reason: "In flight", staffId: staffId,
  }));
  refundsByKey.set("dashboard", { id: "re_dashboard_lost", amount: 100, payment_intent: session.payment_intent, metadata: { parking_refund_id: null }, status: "succeeded" });
  refundsByKey.set("app", { id: "re_app_inflight", amount: 100, payment_intent: session.payment_intent, metadata: { parking_refund_id: id }, status: "succeeded" });
  refundsByKey.set("other", { id: "re_other_account", amount: 900, payment_intent: "pi_other", metadata: { parking_refund_id: null }, status: "succeeded" });
  refundsByKey.set("unknown-app", { id: "re_unknown_app", amount: 100, payment_intent: session.payment_intent, metadata: { parking_refund_id: "unknown" }, status: "succeeded" });
  await Promise.all([runScheduledJob(), runScheduledJob()]);
  await runScheduledJob();
  expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 200 }] });
  expect(sql.query("SELECT amount_cents,status,stripe_refund_id FROM refunds ORDER BY stripe_refund_id").rows).toEqual([
    { amount_cents: 100, status: "succeeded", stripe_refund_id: "re_app_inflight" },
    { amount_cents: 100, status: "succeeded", stripe_refund_id: "re_dashboard_lost" },
  ]);
  expect(refundCalls).toEqual([]);
  await expect(refundOrder(session.metadata.order_id, 101, "Too much", staffId)).rejects.toThrow();
});

it("a failed recent-refund scan does not prevent cron from settling paid checkouts", async () => {
  await paidOrder();
  const { session, token } = await open("SCANFAIL");
  markPaid(session);
  sql.query("UPDATE main.orders SET created_at=at(-180) WHERE property_id=1");
  declineRefundListing = true;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await runCron(new Request("http://localhost/api/cron", { method: "POST", headers: { authorization: `Bearer ${cronSecret}` } }));
    expect(response.status).toBe(500);
    expect(await getPermitByToken(token)).toMatchObject({ status: "active", orders: [{ status: "paid" }] });
  } finally {
    errors.mockRestore();
  }
});

it("defers unidentified legacy submissions instead of recording a duplicate Dashboard refund", async () => {
  const { session } = await paidOrder();
  const id = transaction(tx => requestRefund(tx, {
    orderId: session.metadata.order_id, amountCents: 100, reason: "Legacy submission", staffId: null,
  }));
  sql.query("UPDATE main.refunds SET stripe_idempotency_key='legacy-key' WHERE property_id=1 AND id=$1", [id]);
  refundsByKey.set("legacy", { id: "re_legacy", amount: 100, payment_intent: session.payment_intent, metadata: { parking_refund_id: null }, status: "succeeded" });
  await runRecentRefundJob(performance.now() + 58_000);
  expect(sql.query("SELECT id,status,stripe_refund_id FROM refunds").rows).toEqual([{ id, status: "pending", stripe_refund_id: null }]);
  expect(refundCalls).toEqual([]);
});


it("stops asking about checkouts Stripe no longer knows, such as test ones after going live", async () => {
  await startCheckout(registration, TERMS_VERSION);
  slack.messages.length = 0;
  sql.query("DELETE FROM main.incident_alert_limits WHERE property_id=1");
  sessions.clear();
  const age = (seconds: number) => sql.query(
    "UPDATE main.orders SET created_at=at($1), last_stripe_check_at=NULL WHERE property_id=1", [seconds]);
  const tick = () => runCron(new Request("http://localhost/api/cron", { method: "POST", headers: { authorization: "Bearer " + cronSecret } }));
  const closed = async () => sql.query("SELECT stripe_session_closed_at FROM orders").rows[0].stripe_session_closed_at;

  age(-600);
  expect((await tick()).status).toBe(200);
  expect(await closed()).toBeNull();

  age(-4 * 86_400);
  expect((await tick()).status).toBe(200);
  expect(await closed()).not.toBeNull();
});

const daysAgo = (days: number) => Math.floor(Date.now() / 1_000) - days * 86_400;

it("notices a refund that bounced weeks later even though its notice was lost", async () => {
  const { session, token } = await paidOrder();
  const refund = { id: "re_bounced", amount: 100, payment_intent: session.payment_intent, metadata: { parking_refund_id: null }, status: "succeeded", created: daysAgo(30) };
  expect((await deliver(refund, { type: "refund.created" })).status).toBe(200);
  refundsByKey.set("bounced", { ...refund, status: "failed" });
  await runScheduledJob();
  expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0 }] });
});

it("dates a Stripe refund by when Stripe made it, not when the app noticed", async () => {
  const { session } = await paidOrder();
  const refund = { id: "re_old", amount: 100, payment_intent: session.payment_intent, metadata: {}, status: "succeeded", created: daysAgo(2) };
  expect((await deliver(refund, { type: "refund.created" })).status).toBe(200);
  const { rows: [row] } = sql.query("SELECT created_at FROM refunds");
  expect(row.created_at).toBe(new Date(refund.created * 1_000).toISOString());
});

it("incident checkout_expiry_failed comes from real Stripe SDK rejection without guest data", async () => {
  const { session } = await open();
  declineExpiry = true;
  await startCheckout(registration, TERMS_VERSION);
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  expect(slack.messages[0].text).toContain("Avant Parking \u00b7 Stripe checkout could not be expired (warning)");
  expect(slack.messages[0].text).toContain(definitions.checkout_expiry_failed.title);
  expect(slack.messages[0].text).toContain(session.id);
  const latest = [...sessions.values()].at(-1)!;
  await flushIncidents();
  expect(slack.messages[0].text).toContain(latest.metadata.order_id);
  expect(slack.messages[0].text).toContain("StripeInvalidRequestError");
  expect(slack.messages[0].text).toContain("statusCode=400");
  expect(JSON.stringify(slack.messages)).not.toMatch(/distinctive-guest|PRIVATEPLATE|guest@example.com|TEST-1/);
});
it("incident checkout_missing comes from real Stripe resource_missing response", async () => {
  const { session } = await open();
  sessions.clear();
  sql.query("UPDATE main.orders SET created_at=at(-300) WHERE property_id=1");
  await runCheckoutJob(performance.now()+120000);
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  expect(slack.messages[0].text).toContain("Avant Parking");
  expect(slack.messages[0].text).toContain(definitions.checkout_missing.title);
  expect(slack.messages[0].text).toContain(session.metadata.order_id);
  expect(slack.messages[0].text).toContain("code=resource_missing");
  expect(JSON.stringify(slack.messages)).not.toMatch(/guest@example.com|TEST-1/);
});

it("a property without a key gets a plain refusal and no incident", async () => {
  sql.query("DELETE FROM main.stripe_accounts WHERE property_id=1");
  try {
    await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({ code: "payments_not_configured", message: "This lot is not taking payments yet." });
    const { rows: [property] } = sql.query("SELECT slug FROM properties WHERE id=1");
    const form = new FormData();
    form.set("accepted", "true");
    form.set("termsVersion", TERMS_VERSION);
    for (const [name, value] of Object.entries(registration)) form.set(name, String(value));
    const quoted = await registerAction(property.slug, { ok: true }, form);
    const updated = quoted.updatedQuote!;
    expect(updated).toBeDefined();
    form.set("endsAt", updated.endsAt);
    form.set("amountCents", String(updated.amountCents));
    expect(await registerAction(property.slug, { ok: true }, form))
      .toEqual({ ok: false, error: "This lot is not taking payments yet." });
    await flushIncidents();
    expect(slack.messages).toEqual([]);
    expect(sql.query("SELECT id FROM orders").rows).toEqual([]);
  } finally { await saveStripeAccount({ secretKey: "sk_test_synthetic_checkout" }, staffId); }
});


it("Stripe initialization failure on a known checkout still reports a webhook incident", async () => {
  const { session } = await open();
  session.status = "complete";
  session.payment_status = "paid";
  sql.query("DELETE FROM main.stripe_accounts WHERE property_id=1");
  try {
    const response = await deliver(session);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Stripe webhook processing failed");
    await flushIncidents();
    expect(slack.messages).toHaveLength(1);
    expect(slack.messages[0].text).toContain(definitions.stripe_webhook_failed.title);
  } finally { await saveStripeAccount({ secretKey: "sk_test_synthetic_checkout" }, staffId); }
});


it("property webhook settles its own paid order and rejects another property's secret and order", async () => {
  const { POST: propertyWebhook } = await import("@/app/api/stripe/webhook/[property]/route");
  const { accountEncryptionKey, encryptAccountSecret } = await import("@/lib/server/account-cipher");
  const secret = "whsec_other_property";
  await withProperty(101, () => saveStripeAccount({ secretKey: "sk_test_second_property" }, staffId));
  sql.query("UPDATE main.stripe_accounts SET webhook_secret_ciphertext=$1 WHERE property_id=101", [
    encryptAccountSecret(secret, "stripe:101:webhook-secret", accountEncryptionKey(process.env.MAIL_SECRET_KEY!)),
  ]);
  sql.query("UPDATE main.settings SET capacity=10 WHERE property_id=101");
  const { session: first } = await open();
  const second = await withProperty(101, async () => {
    const result = await startCheckout({ ...registration, plate: "SECOND" }, TERMS_VERSION);
    return [...sessions.values()].find(s => s.url === result.url)!;
  });
  for (const session of [first, second]) { session.status = "complete"; session.payment_status = "paid"; }
  const send = (session: SyntheticSession, signingSecret: string, slug = "other-101") => {
    const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: session } });
    return propertyWebhook(new Request(`http://localhost/api/stripe/webhook/${slug}`, { method: "POST", body: payload,
      headers: { "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret: signingSecret }) } }),
    { params: Promise.resolve({ property: slug }) });
  };
  expect((await send(second, webhookSecret)).status).toBe(400);
  expect((await send(first, secret)).status).toBe(500);
  expect(sql.query("SELECT status FROM main.orders WHERE property_id=1 AND id=$1", [first.metadata.order_id]).rows[0].status).toBe("pending");
  expect(sql.query("SELECT status FROM main.orders WHERE property_id=101 AND id=$1", [second.metadata.order_id]).rows[0].status).toBe("pending");
  expect((await send(second, secret)).status).toBe(200);
  expect(sql.query("SELECT status FROM main.orders WHERE property_id=101 AND id=$1", [second.metadata.order_id]).rows[0].status).toBe("paid");
  expect((await send(second, secret, "missing-property")).status).toBe(404);
});

it("disabled Stripe charges refuse checkout before creating a hold without incidents", async () => {
  sql.query("UPDATE main.stripe_accounts SET charges_enabled=0 WHERE property_id=1");
  resetIncidentLimits();
  const log = vi.spyOn(console, "error");
  try {
    await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({code:"payments_not_configured",message:"This lot is not taking payments yet."});
    expect(sql.query("SELECT * FROM orders").rows).toEqual([]);
    await flushIncidents();
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); sql.query("UPDATE main.stripe_accounts SET charges_enabled=1 WHERE property_id=1"); }
});

it("refuses a booking whose terms version is not the current one, before reserving anything", async () => {
  const count = async () => sql.query("SELECT count(*) AS n FROM orders").rows[0].n;
  const before = await count();
  await expect(startCheckout(registration, "an-older-version")).rejects.toMatchObject({ code: "terms_changed" });
  expect(await count()).toBe(before);
  expect(sessions.size).toBe(0);
});

it("never hands a guest a checkout whose hold was released while Stripe was opening it", async () => {
  const stripe = await getStripe();
  const create = stripe.checkout.sessions.create.bind(stripe.checkout.sessions);
  const spy = vi.spyOn(stripe.checkout.sessions, "create").mockImplementation(async (params, options) => {
    const session = await create(params!, options);
    transaction(tx => booking.voidOrder(tx, session.metadata!.order_id));
    return session;
  });
  try {
    await expect(startCheckout(registration, TERMS_VERSION)).rejects.toMatchObject({ code: "checkout_replaced" });
  } finally { spy.mockRestore(); }
  expect([...sessions.values()].map(session => session.status)).toEqual(["expired"]);
});

it("resuming an expired checkout frees the space at once", async () => {
  const { session, token } = await open();
  session.status = "expired";
  await expect(resumeCheckout(token)).rejects.toMatchObject({ code: "checkout_unavailable" });
  expect(sql.query("SELECT status FROM orders").rows).toEqual([{ status: "void" }]);
  expect(transaction(booking.occupiedCount)).toBe(0);
});

it("an expired checkout event frees the space and marks the checkout closed", async () => {
  const { session } = await open();
  session.status = "expired";
  expect((await deliver(session, { type: "checkout.session.expired" })).status).toBe(200);
  expect(sql.query("SELECT status,stripe_session_closed_at FROM orders").rows).toEqual([{ status: "void", stripe_session_closed_at: expect.any(String) }]);
});

it("refuses to record a Stripe refund whose amount differs from the one staff asked for", async () => {
  const { session } = await paidOrder();
  const id = transaction(tx => requestRefund(tx, { orderId: session.metadata.order_id, amountCents: 100, reason: "Desk", staffId }));
  sql.query("UPDATE main.refunds SET created_at=at(-180) WHERE property_id=1 AND id=$1", [id]);
  refundsByKey.set("wrong", { id: "re_wrong", amount: 200, payment_intent: session.payment_intent, metadata: { parking_refund_id: id }, status: "succeeded" });
  await expect(runRefundJob(performance.now() + 58_000)).rejects.toThrow("Refund recovery failed");
  expect(sql.query("SELECT status,stripe_refund_id FROM refunds").rows).toEqual([{ status: "pending", stripe_refund_id: null }]);
});
