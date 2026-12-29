import { readFileSync } from "node:fs";
import Stripe from "stripe";
import { quote } from "../../lib/pricing";
import type { Settings } from "../../lib/types";
import { flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startFakeSlack } from "../e2e/local-stack";
const disabledModeThrow = `lib/pricing.ts:${readFileSync("lib/pricing.ts", "utf8").split("\n").findIndex(line => line.includes('"This parking mode is disabled"')) + 1}`;
const injected = vi.hoisted(() => ({ fail: false, outage: false, slow: false, live: false, accountFailure: false }));
vi.mock("../../lib/db", () => { const query = vi.fn(async (sql: string) => {
  if (injected.slow) await new Promise(resolve => setTimeout(resolve, 1500));
  if (sql.includes("FROM stripe_accounts")) { if (injected.accountFailure) throw new Error("lookup failed"); return [{stripeAccountId:"acct_Synthetic123",livemode:injected.live}]; }
  if (injected.outage) throw new Error("database unavailable");
  if (sql.includes("SELECT id FROM properties")) return [{id:1}];
  if (sql.includes("SELECT name FROM properties")) return [{name:"Fault Hotel"}];
  if (sql.includes("FROM refunds r")) return [];
  if (sql.includes("incident_alert_limits")) return [{kind:"claimed"}];
  if (injected.fail) throw new Error("unique-guest@example.test SECRETPLATE");
  return [];
});
return { DB_QUERY_BUDGET_MS: 6000, query, unscopedQuery: query, currentPropertyId: () => 1,
  withProperty: (_id: number, fn: () => Promise<unknown>) => fn() };
});
vi.mock("next/server", () => ({ after: () => { throw new Error("No request context"); } }));
vi.mock("../../lib/server/stripe", () => ({ STRIPE_REQUEST_TIMEOUT_MS: 1000, getStripe: () => { throw new Error("unique-guest@example.test SECRETPLATE"); } }));
import { definitions, reportIncident } from "../../lib/server/incidents";
import { POST as cron } from "../../app/api/cron/route";
import { POST as webhook } from "../../app/api/stripe/webhook/route";
import { scheduleNotifications } from "../../lib/server/notifications";
import { onRequestError } from "../../instrumentation";
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
vi.mock("../../lib/server/mail-account", () => ({ SMTP_SEND_TIMEOUT_MS: 10000, mailConfigured: () => true, sendAccountEmail: vi.fn() }));
const log=vi.spyOn(console,"error").mockImplementation(() => {});
beforeAll(async () => { slack=await startFakeSlack(); vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  vi.stubEnv("CRON_SECRET","synthetic-cron"); vi.stubEnv("STRIPE_WEBHOOK_SECRET","synthetic-hook"); vi.stubEnv("NEXT_RUNTIME","nodejs"); });
let testTime = Date.now();
beforeEach(async () => {
  await flushIncidents();
  resetIncidentLimits();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testTime += 120_000);
  injected.fail = true;
  injected.live = false;
  injected.accountFailure = false;
  slack.messages.length = 0;
  log.mockClear();
});
afterEach(() => vi.useRealTimers());
afterAll(async () => { await slack.stop(); vi.unstubAllEnvs(); log.mockRestore(); });
function received(kind: string) {
  expect(slack.messages.length).toBeGreaterThanOrEqual(1);
  expect(slack.messages[0].text).toContain("Fault Hotel");
  expect(slack.messages[0].text).toContain(definitions[kind as keyof typeof definitions].title);
  const all=JSON.stringify([slack.messages,log.mock.calls]);
  expect(all).not.toContain("unique-guest"); expect(all).not.toContain("SECRETPLATE");
}
test("a thrown real cron job reports scheduled_job_failed and preserves HTTP 500", async () => {
  expect((await cron(new Request("http://localhost/api/cron",{method:"POST",headers:{authorization:"Bearer synthetic-cron"}}))).status).toBe(500);
  await flushIncidents(); received("scheduled_job_failed");
});
test("Stripe processing failure reports stripe_webhook_failed through the route", async () => {
  expect((await webhook(failedWebhookRequest())).status).toBe(500);
  await flushIncidents(); received("stripe_webhook_failed");
});
test("a failed post-settlement notification job reports notification_job_failed", async () => {
  await scheduleNotifications(); await flushIncidents(); received("notification_job_failed");
});
test("Next request hook reports unexpected_request_error without URL or headers", async () => {
  await onRequestError(new Error("unique-guest@example.test SECRETPLATE"), {path:"/p/private-token",method:"GET",headers:{cookie:"private-cookie"}},
    {routerKind:"App Router",routePath:"/p/[token]",routeType:"render",revalidateReason:undefined});
  await flushIncidents(); received("unexpected_request_error");
  expect(JSON.stringify(slack.messages)).not.toContain("private-token");
});

test("database outage still posts once for two identical incidents", async () => {
  injected.outage = true;
  try {
    const error = Object.assign(new Error("unique-guest@example.test SECRETPLATE"), { code: "ECONNREFUSED" });
    const incident = { kind: "database_connection_failed", error } as const;
    reportIncident(incident); reportIncident(incident);
    await flushIncidents();
  expect(slack.messages).toHaveLength(1);
    expect(slack.messages[0].text.split("\n")[0]).toBe("Fault Hotel \u00b7 Idle database connection failed (error)");
    expect(JSON.stringify([slack.messages, log.mock.calls])).not.toContain("SECRETPLATE");
  } finally { injected.outage = false; }
});

test("missing webhook configuration is reported without changing 500 wording", async () => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
  try {
    const request = failedWebhookRequest();
    vi.spyOn(request, "text").mockRejectedValueOnce(new Error("unique-guest@example.test SECRETPLATE"));
    const response = await webhook(request);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("STRIPE_WEBHOOK_SECRET is required.");
    await flushIncidents(); received("stripe_webhook_failed");
  } finally { vi.stubEnv("STRIPE_WEBHOOK_SECRET", "synthetic-hook"); }
});
test("every failed cron job is logged individually", async () => {
  await cron(new Request("http://localhost/api/cron",{method:"POST",headers:{authorization:"Bearer synthetic-cron"}}));
  expect(log.mock.calls.filter(call => String(call[0]).includes('"kind":"scheduled_job_failed"')).length).toBeGreaterThan(1);
});

test("webhook 500 returns before slow DB claims and hanging Slack", async () => {
  injected.slow = true; slack.state.hang = true;
  const start = performance.now();
  try {
    const request = failedWebhookRequest();
    vi.spyOn(request, "text").mockRejectedValueOnce(new Error("unique-guest@example.test SECRETPLATE"));
    const response = await webhook(request);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Stripe webhook processing failed");
    expect(performance.now()-start).toBeLessThan(800);
  } finally { injected.slow = false; slack.state.hang = false; }
}, 15000);

function failedWebhookRequest() {
  const payload = JSON.stringify({type:"checkout.session.completed",data:{object:{id:"cs_failure",metadata:{order_id:"order_failure"}}}});
  return new Request("http://localhost/api/stripe/webhook", {method:"POST",body:payload,headers:{
    "stripe-signature": new Stripe("sk_test_signer").webhooks.generateTestHeaderString({payload,secret:"synthetic-hook"}),
  }});
}


test("Stripe account job failures keep their job label", async () => {
 reportIncident({kind:"scheduled_job_failed",job:"stripe_account",error:new Error("failed")});
 await flushIncidents();
 expect(slack.messages[0].text).toContain("*Job:* stripe_account");
});

const permitId = "00000000-0000-4000-8000-000000000001";
const stripeSessionId = "cs_test_12345678901234567890";
test.each(Object.keys(definitions) as (keyof typeof definitions)[])("%s tells readers what happened and what to do", async kind => {
  reportIncident({kind}); await flushIncidents();
  expect(definitions[kind].meaning.trim().length).toBeGreaterThan(0);
  expect(definitions[kind].action.trim().length).toBeGreaterThan(0);
  expect(slack.messages[0].text).toContain(`*Means:* ${definitions[kind].meaning}`);
  expect(slack.messages[0].text).toContain(`*Do:* ${definitions[kind].action}`);
});
test.each([
  { live: false, path: "test/search", ids: { stripeSessionId }, id: stripeSessionId },
  { live: true, path: "search", ids: { paymentIntentId: "pi_12345678901234567890" }, id: "pi_12345678901234567890" },
  { live: true, path: "search", ids: { stripeRefundId: "re_12345678901234567890" }, id: "re_12345678901234567890" },
])("Stripe link uses the property account and $path for $id", async ({ live, path, ids, id }) => {
  injected.live = live;
  reportIncident({ kind: "checkout_missing", ...ids });
  await flushIncidents();
  expect(slack.messages[0].text).toContain(`<https://dashboard.stripe.com/acct_Synthetic123/${path}?query=${id}|Stripe>`);
});
test("failed account lookup still posts without a Stripe link", async () => {
  injected.accountFailure = true;
  reportIncident({ kind: "checkout_missing", stripeSessionId });
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  expect(slack.messages[0].text).not.toContain("*Links:*");
});
test.each([[permitId,"https://parking.example",true],["bad","https://parking.example",false],[stripeSessionId,"https://parking.example",false],[permitId,"",false]] as const)("permit link validates permit %s and site %s", async (id,site,present) => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL",site);
  try {
    reportIncident({kind:"staff_mutation_failed",permitId:id}); await flushIncidents();
    expect(slack.messages[0].text.includes("|Permit>")).toBe(present);
    if (present) expect(slack.messages[0].text).toContain(`<https://parking.example/staff?permit=${id}|Permit>`);
  } finally { vi.stubEnv("NEXT_PUBLIC_SITE_URL",""); }
});
test("Slack reference matches its log record and layout", async () => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubEnv("APP_RELEASE", "test-release");
  reportIncident({ kind: "checkout_missing", error: new Error(), stripeSessionId, permitId });
  await flushIncidents();
  const record = JSON.parse(String(log.mock.calls[0][0]));
  expect(record.ref).toMatch(/^[a-f0-9]{8}$/);
  expect(slack.messages[0].text.split("\n")).toEqual([
    "Fault Hotel \u00b7 Stripe does not know checkout (warning)",
    "*Guest:* could not be read",
    `*Means:* ${definitions.checkout_missing.meaning}`,
    `*Do:* ${definitions.checkout_missing.action}`,
    `*Ref:* ${record.ref}`,
    `*Links:* <https://dashboard.stripe.com/acct_Synthetic123/test/search?query=${stripeSessionId}|Stripe> \u00b7 <https://parking.example/staff?permit=${permitId}|Permit>`,
    `*Related IDs:* propertyId=1, permitId=${permitId}, stripeSessionId=${stripeSessionId}`,
    "*Error:* Error",
    "*Environment:* test \u00b7 *Release:* test-release",
  ]);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
});
test("Slack reports the source of a real pricing error and shares its console reference", async () => {
  let error: unknown;
  try {
    quote({ hourlyEnabled: false } as Settings, "hourly", 60, new Date());
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(RangeError);
  reportIncident({ kind: "unexpected_request_error", error });
  await flushIncidents();
  const record = JSON.parse(String(log.mock.calls[0][0]));
  expect(record.ref).toMatch(/^[a-f0-9]{8}$/);
  expect(slack.messages[0].text.split("\n")).toContain(`*Where:* ${disabledModeThrow} \u00b7 *Ref:* ${record.ref}`);
});

test("a failed guest outcome query still posts with a fixed message", async () => {
  reportIncident({ kind: "checkout_missing", orderId: permitId });
  await flushIncidents();
  received("checkout_missing");
  expect(slack.messages[0].text.split("\n")[1]).toBe("*Guest:* could not be read");
});
test("email contains plain URLs", async () => {
  const { sendAccountEmail } = await import("../../lib/server/mail-account");
  vi.stubEnv("ALERT_EMAIL","owner@example.test"); vi.stubEnv("NEXT_PUBLIC_SITE_URL","https://parking.example");
  try {
    reportIncident({kind:"checkout_missing",stripeSessionId,permitId}); await flushIncidents();
    const message=vi.mocked(sendAccountEmail).mock.calls.at(-1)![0];
    expect(message.text.split("\n")).toContain(
      `*Links:* https://dashboard.stripe.com/acct_Synthetic123/test/search?query=${stripeSessionId} \u00b7 https://parking.example/staff?permit=${permitId}`,
    );
  } finally { vi.stubEnv("ALERT_EMAIL",""); vi.stubEnv("NEXT_PUBLIC_SITE_URL",""); }
});
