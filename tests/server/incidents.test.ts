import Stripe from "stripe";
import { flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startFakeSlack } from "../e2e/local-stack";
const injected = vi.hoisted(() => ({ fail: false, outage: false, slow: false }));
vi.mock("../../lib/db", () => { const query = vi.fn(async (sql: string) => {
  if (injected.slow) await new Promise(resolve => setTimeout(resolve, 1500));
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
import { reportIncident } from "../../lib/server/incidents";
import { POST as cron } from "../../app/api/cron/route";
import { POST as webhook } from "../../app/api/stripe/webhook/route";
import { scheduleNotifications } from "../../lib/server/notifications";
import { onRequestError } from "../../instrumentation";
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
const log=vi.spyOn(console,"error").mockImplementation(() => {});
beforeAll(async () => { slack=await startFakeSlack(); vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  vi.stubEnv("CRON_SECRET","synthetic-cron"); vi.stubEnv("STRIPE_WEBHOOK_SECRET","synthetic-hook"); vi.stubEnv("NEXT_RUNTIME","nodejs"); });
beforeEach(async () => { await flushIncidents(); resetIncidentLimits(); injected.fail=true; slack.messages.length=0; log.mockClear(); });
afterAll(async () => { await slack.stop(); vi.unstubAllEnvs(); log.mockRestore(); });
function received(kind: string) {
  expect(slack.messages.length).toBeGreaterThanOrEqual(1);
  expect(slack.messages[0].text).toContain("Fault Hotel");
  expect(slack.messages[0].text).toContain(kind);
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
 expect(JSON.stringify([slack.messages,log.mock.calls])).toContain('stripe_account');
});
