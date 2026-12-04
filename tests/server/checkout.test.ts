import { once } from "node:events";
import { createServer } from "node:http";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/stripe/webhook/route";
import { getPermitByToken, releaseHold, resumeCheckout, startCheckout, startExtension } from "@/lib/server/checkout";
import { getSettings, updateSettings } from "@/lib/server/settings";
import { startDatabase } from "../db/harness";

const webhookSecret = "whsec_synthetic_checkout";
const signer = new Stripe("sk_test_synthetic_checkout");
const registration = { room: "101", plate: "TEST-1", email: "guest@example.com", mode: "hourly", quantity: 1 } as const;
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
const refundCalls: { key?: string; amount: number; paymentIntent: string | null; localId: string | null }[] = [];
const confirmationKeys: string[] = [];
let declineCreation = false;
let refundStatus = "succeeded";
let db: Awaited<ReturnType<typeof startDatabase>>;

const fake = createServer(async (request, response) => {
  const send = (status: number, object: object) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(object));
  };
  let body = "";
  for await (const part of request) body += part.toString();
  const form = new URLSearchParams(body);
  if (request.url === "/v1/checkout/sessions" && request.method === "POST") {
    if (declineCreation) return send(400, { error: { type: "invalid_request_error", message: "Synthetic creation failure" } });
    const id = "cs_test_synthetic_" + (sessions.size + 1);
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
    if (!session) return send(404, { error: { type: "invalid_request_error", message: "Unknown synthetic session" } });
    if (match[2]) {
      if (session.status !== "open") return send(400, { error: { type: "invalid_request_error", message: "Session is not open" } });
      session.status = "expired";
    }
    return send(200, session);
  }
  if (request.url === "/v1/refunds" && request.method === "POST") {
    refundCalls.push({
      key: request.headers["idempotency-key"]?.toString(),
      amount: Number(form.get("amount")),
      paymentIntent: form.get("payment_intent"),
      localId: form.get("metadata[parking_refund_id]"),
    });
    return send(200, { id: "re_synthetic", status: refundStatus });
  }
  if (request.url === "/emails" && request.method === "POST") {
    confirmationKeys.push(String(request.headers["idempotency-key"]));
    return send(200, { id: "email_synthetic" });
  }
  return send(404, { error: { type: "invalid_request_error", message: "Unknown synthetic endpoint" } });
});

beforeAll(async () => {
  db = await startDatabase();
  const { port } = db.pool.options;
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const address = fake.address();
  if (!address || typeof address === "string") throw new Error("Synthetic HTTP server did not open a TCP port.");
  const base = "http://127.0.0.1:" + address.port;
  vi.stubEnv("DATABASE_URL", "postgres://postgres:test-only@127.0.0.1:" + port + "/postgres");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("PERMIT_LINK_SECRET", "synthetic-permit-signing-key");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_synthetic_checkout");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", webhookSecret);
  vi.stubEnv("STRIPE_API_BASE", base);
  vi.stubEnv("RESEND_API_KEY", "re_synthetic_checkout");
  vi.stubEnv("EMAIL_FROM", "parking@example.com");
  vi.stubEnv("RESEND_BASE_URL", base);
}, 120_000);

afterAll(async () => {
  if (fake.listening) await new Promise<void>((resolve) => fake.close(() => resolve()));
  if (db) await db.stop();
  vi.unstubAllEnvs();
}, 30_000);

beforeEach(async () => {
  sessions.clear();
  refundCalls.length = 0;
  confirmationKeys.length = 0;
  declineCreation = false;
  refundStatus = "succeeded";
  await db.pool.query("TRUNCATE notifications,audit_events,refunds,orders,permits CASCADE");
  await db.pool.query("UPDATE settings SET capacity=20,hourly_rate_cents=300,overnight_enabled=true,overnight_durations=ARRAY[1,2,3,4,5,7],notify_expiring=false,notify_expired=false");
});

async function open(plate: string = registration.plate) {
  const { url } = await startCheckout({ ...registration, plate });
  const session = [...sessions.values()].find((item) => item.url === url);
  if (!session) throw new Error("No synthetic session for returned URL.");
  const token = new URL(session.form.get("cancel_url") ?? "").pathname.split("/").at(-1)!;
  return { session, token };
}

function markPaid(session: SyntheticSession) {
  session.status = "complete";
  session.payment_status = "paid";
}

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

async function expectPending(token: string) {
  const permit = await getPermitByToken(token);
  expect(permit).toMatchObject({ status: "pending", orders: [{ status: "pending" }] });
  expect((await db.pool.query("SELECT id FROM notifications")).rowCount).toBe(0);
  expect(confirmationKeys).toEqual([]);
}

describe("synthetic checkout against embedded Postgres", () => {
  it("rejects a bad signature without activating a paid session", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session, { valid: false })).status).toBe(400);
    await expectPending(token);
  });

  it("activates once and sends one confirmation on duplicate delivery", async () => {
    const { session, token } = await open();
    expect(session.form.get("allowed_payment_method_types[0]")).toBe("card");
    expect(session.form.get("client_reference_id")).toBe(session.metadata.order_id);
    expect(session.form.get("line_items[0][price_data][product_data][description]")).toMatch(/^Valid until /);
    expect((await resumeCheckout(token)).url).toBe(session.url);
    expect(await getPermitByToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeNull();
    markPaid(session);
    const replies = await Promise.all([deliver(session), deliver(session)]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(await getPermitByToken(token)).toMatchObject({
      status: "active", plate: "TEST1", orders: [{ status: "paid", stripeSessionId: session.id, amountCents: 300 }],
    });
    const key = "confirmation:" + session.metadata.order_id;
    expect((await db.pool.query("SELECT dedupe_key FROM notifications")).rows).toEqual([{ dedupe_key: key }]);
    expect(confirmationKeys).toEqual([key]);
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
    await db.pool.query("UPDATE settings SET capacity=1");
    const { session, token } = await open();
    const orderId = session.metadata.order_id;
    await db.pool.query("UPDATE orders SET hold_expires_at=now()-interval '1 minute' WHERE id=$1", [orderId]);
    await db.pool.query("SELECT void_order($1)", [orderId]);
    await open("FULL-2");
    markPaid(session);
    const { rows } = await db.pool.query("SELECT settle_order($1,$2,$3,$4) AS outcome",
      [orderId, session.id, session.payment_intent, session.amount_total]);
    expect(rows).toEqual([{ outcome: "refund_due" }]);
    expect(refundCalls).toEqual([]);

    expect((await deliver(session)).status).toBe(200);
    expect((await deliver(session)).status).toBe(200);
    expect(await getPermitByToken(token)).toMatchObject({ status: "void", orders: [{ status: "refund_due", refundedCents: 0 }] });
    const { rows: refunds } = await db.pool.query("SELECT id, amount_cents, status, stripe_refund_id, staff_id FROM refunds");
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
    expect(confirmationKeys).toEqual([]);
  });

  it("reconciles a failed refund event before the create response saves the Stripe ID", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session)).status).toBe(200);
    const { rows: [{ id }] } = await db.pool.query("SELECT request_refund($1,300,'Desk correction',NULL) AS id", [session.metadata.order_id]);
    const refund = {
      id: "re_failed", status: "failed", amount: 300, payment_intent: session.payment_intent,
      metadata: { parking_refund_id: id },
    };
    expect((await deliver(refund, { type: "refund.failed" })).status).toBe(200);
    expect((await deliver({ ...refund, status: "succeeded" }, { type: "refund.updated" })).status).toBe(200);
    expect((await db.pool.query("SELECT status,stripe_refund_id FROM refunds WHERE id=$1", [id])).rows)
      .toEqual([{ status: "failed", stripe_refund_id: "re_failed" }]);
    expect(await getPermitByToken(token)).toMatchObject({ orders: [{ refundedCents: 0 }] });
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
    await expect(startCheckout(registration)).rejects.toThrow("Synthetic creation failure");
    expect((await db.pool.query("SELECT status FROM orders")).rows).toEqual([{ status: "void" }]);
    expect((await db.pool.query("SELECT status FROM permits")).rows).toEqual([{ status: "void" }]);
  });

  it("prices extensions at the current rate and accepts settings for a disabled mode with no durations", async () => {
    const { session, token } = await open();
    markPaid(session);
    expect((await deliver(session)).status).toBe(200);
    const before = await getPermitByToken(token);
    const settings = await getSettings();
    expect(await updateSettings({ ...settings, hourlyRateCents: 475, overnightEnabled: false, overnightDurations: [] }, "synthetic"))
      .toMatchObject({ hourlyRateCents: 475, checkoutTime: "11:00", overnightDurations: [] });
    const result = await startExtension(token, 1, "hourly");
    const extension = [...sessions.values()].find((item) => item.url === result.url)!;
    expect(extension.amount_total).toBe(475);
    markPaid(extension);
    expect((await deliver(extension)).status).toBe(200);
    const after = await getPermitByToken(token);
    expect(Date.parse(after!.endsAt) - Date.parse(before!.endsAt)).toBe(3_600_000);
    expect(after!.orders.find((order) => order.kind === "initial")?.amountCents).toBe(300);
  });
});
