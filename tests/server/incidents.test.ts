import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { startFakeSlack } from "../e2e/local-stack";
const injected = vi.hoisted(() => ({ fail: false, outage: false }));
vi.mock("../../lib/db", () => ({ DB_QUERY_BUDGET_MS: 6000, query: vi.fn(async (sql: string) => {
  if (injected.outage) throw new Error("database unavailable");
  if (sql.includes("SELECT property_name")) return [{propertyName:"Fault Hotel"}];
  if (sql.includes("incident_alert_limits")) return [{property:"Fault Hotel"}];
  if (injected.fail) throw new Error("unique-guest@example.test SECRETPLATE");
  return [];
}) }));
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
beforeEach(() => { injected.fail=true; slack.messages.length=0; log.mockClear(); });
afterAll(async () => { await slack.stop(); vi.unstubAllEnvs(); log.mockRestore(); });
function received(kind: string) {
  expect(slack.messages).toHaveLength(1);
  expect(slack.messages[0].text).toContain("Fault Hotel");
  expect(slack.messages[0].text).toContain(kind);
  const all=JSON.stringify([slack.messages,log.mock.calls]);
  expect(all).not.toContain("unique-guest"); expect(all).not.toContain("SECRETPLATE");
}
test("a thrown real cron job reports scheduled_job_failed and preserves HTTP 500", async () => {
  expect((await cron(new Request("http://localhost/api/cron",{method:"POST",headers:{authorization:"Bearer synthetic-cron"}}))).status).toBe(500);
  received("scheduled_job_failed");
});
test("Stripe initialization failure reports stripe_webhook_failed through the route", async () => {
  expect((await webhook(new Request("http://localhost/api/stripe/webhook",{method:"POST",headers:{"stripe-signature":"synthetic"}}))).status).toBe(500);
  received("stripe_webhook_failed");
});
test("a failed post-settlement notification job reports notification_job_failed", async () => {
  await scheduleNotifications(); received("notification_job_failed");
});
test("Next request hook reports unexpected_request_error without URL or headers", async () => {
  await onRequestError(new Error("unique-guest@example.test SECRETPLATE"), {path:"/p/private-token",method:"GET",headers:{cookie:"private-cookie"}},
    {routerKind:"App Router",routePath:"/p/[token]",routeType:"render",revalidateReason:undefined});
  received("unexpected_request_error");
  expect(JSON.stringify(slack.messages)).not.toContain("private-token");
});

test("database outage still posts once for two identical incidents", async () => {
  injected.outage = true;
  try {
    const error = Object.assign(new Error("unique-guest@example.test SECRETPLATE"), { code: "ECONNREFUSED" });
    const incident = { kind: "database_connection_failed", error } as const;
    await reportIncident(incident); await reportIncident(incident);
    expect(slack.messages).toHaveLength(1);
    expect(slack.messages[0].text.split("\n")[0]).toBe("Fault Hotel \u00b7 Idle database connection failed (error)");
    expect(JSON.stringify([slack.messages, log.mock.calls])).not.toContain("SECRETPLATE");
  } finally { injected.outage = false; }
});
