import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import { useTestProperty } from "../../lib/db";
import * as sqlite from "../../lib/sqlite";
import * as alerts from "../../lib/server/alert-records";
let database: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
import { reportIncident, flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";

const log = vi.spyOn(console, "error").mockImplementation(() => {});
let post = vi.fn<typeof fetch>();
beforeEach(() => {
  resetIncidentLimits(); database = startDatabase(); sql = openSql(database.file); useTestProperty(1);
  log.mockClear();
  post = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", post); vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", "https://example.test/hook");
});
afterEach(async () => { await flushIncidents(); vi.mocked(sqlite.transactionAcrossProperties).mockRestore?.(); vi.mocked(alerts.claimAlertSlot).mockRestore?.(); sql.close(); database.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
test("hostile stack and getters never throw, even when console throws", async () => {
  expect(() => reportIncident({ kind: "checkout_expiry_failed", error: Object.assign(new Error(), { stack: 123 }) })).not.toThrow();
  expect(() => reportIncident({ kind: "checkout_expiry_failed", get error() { throw new Error(); } })).not.toThrow();
  log.mockImplementationOnce(() => { throw new Error(); });
  expect(() => reportIncident({ kind: "checkout_expiry_failed" })).not.toThrow();
  await flushIncidents();
});
test("exact review privacy counterexamples never enter console or Slack", async () => {
  class Toyota extends Error {}
  const message = "guest@example.test PRIVATEPLATE\n    at injected (" + process.cwd() + "/lib/server/checkout.ts:8:1)";
  const error = Object.assign(new Toyota(message), { code: "ABC123", type: "Toyota", decline_code: "ABC123", statusCode: 4242424242424242 });
  error.stack = `${error.name}: ${message}\n    at PRIVATEPLATE (${process.cwd()}/app/guest@example.test/4242424242424242.ts:8:1)`;
  reportIncident({ kind: "guest_checkout_failed", error, stripeSessionId: "cs_test_ABC123" });
  await flushIncidents();
  const all = JSON.stringify([log.mock.calls, post.mock.calls]);
  for (const value of ["Toyota", "ABC123", "4242424242424242", "PRIVATEPLATE", "guest@example.test", "injected", "checkout.ts"]) expect(all).not.toContain(value);
  expect(post).toHaveBeenCalledTimes(1);
});
test.each([false, true])("process suppression survives a database availability switch (down=%s)", async down => {
  const original = sqlite.transactionAcrossProperties;
  const calls = vi.spyOn(sqlite, "transactionAcrossProperties").mockImplementation(fn => {
    if (down) throw new Error("DB down");
    return original(fn);
  });
  reportIncident({ kind: "notification_gave_up", error: Object.assign(new Error(), { code: "rate_limit" }) }); await flushIncidents();
  calls.mockImplementation(fn => {
    if (!down) throw new Error("DB down");
    return original(fn);
  });
  reportIncident({ kind: "notification_gave_up", error: Object.assign(new Error(), { code: "rate_limit" }) }); await flushIncidents();
  expect(post).toHaveBeenCalledTimes(1);
});
test.each([false, true])("failed Slack delivery releases DB claim and lets the next occurrence post (timeout=%s)", async timeout => {
  if (timeout) post.mockImplementationOnce(() => new Promise(() => {}));
  else post.mockResolvedValueOnce(new Response(null, { status: 503 }));
  reportIncident({ kind: "guest_checkout_failed" }); await flushIncidents();
  expect(sql.query("SELECT last_posted_at FROM incident_alert_limits").rows).toEqual([{ last_posted_at: "1970-01-01T00:00:00.000Z" }]);
  reportIncident({ kind: "guest_checkout_failed" }); await flushIncidents();
  expect(post).toHaveBeenCalledTimes(2);
});
test("synchronous log and caller complete before slow DB and hanging Slack", async () => {
  vi.spyOn(alerts, "claimAlertSlot").mockImplementation(() => {
    const end = performance.now() + 1500;
    while (performance.now() < end) { /* Synchronous SQLite wait. */ }
    throw new Error("slow database");
  }); post.mockImplementation(() => new Promise(() => {}));
  const start = performance.now();
  reportIncident({ kind: "guest_checkout_failed" });
  expect(log).toHaveBeenCalledTimes(1);
  expect(performance.now() - start).toBeLessThan(100);

  await flushIncidents();
}, 10000);
test("third review counterexamples: shaped strings, invented classes and changing getters never leak", async () => {
  class SecretplateError extends Error {}
  let reads = 0;
  const error = Object.assign(new SecretplateError("x"), { code: "private_plate", requestId: "req_PRIVATEPLATE123" });
  Object.defineProperty(error, "statusCode", { get: () => (reads++ ? "guest@example.test" : 500) });
  error.stack = `SecretplateError: x\n    at ABC123 (${process.cwd()}/app/privateplate.ts:4242424242424242:1)`;
  reportIncident({ kind: "guest_checkout_failed", error });
  await flushIncidents();
  const all = JSON.stringify([log.mock.calls, post.mock.calls]);
  for (const value of ["Secretplate", "private_plate", "PRIVATEPLATE", "privateplate", "ABC123", "4242424242424242", "guest@example.test"]) {
    expect(all).not.toContain(value);
  }
  expect(reads).toBe(1);
  expect(all).toContain("statusCode=500");
});
test("the same systemic error posts once even when Stripe request IDs differ", async () => {
  for (const requestId of ["req_aaaaaaaaaaaa", "req_bbbbbbbbbbbb"]) {
    reportIncident({ kind: "checkout_missing", error: Object.assign(new Error(), { code: "resource_missing", requestId }) });
    await flushIncidents();
  }
  expect(post).toHaveBeenCalledTimes(1);
});
test("a database 'recently posted' answer survives a later outage", async () => {
  sql.query("INSERT INTO main.incident_alert_limits(property_id,kind,fingerprint,last_posted_at) VALUES (1,'guest_checkout_failed',$1,at(0))", [JSON.stringify([1, "guest_checkout_failed", null, "none", {}])]);
  reportIncident({ kind: "guest_checkout_failed" }); await flushIncidents();
  vi.spyOn(sqlite, "transactionAcrossProperties").mockImplementation(() => { throw new Error("DB down"); });
  reportIncident({ kind: "guest_checkout_failed" }); await flushIncidents();
  expect(post).not.toHaveBeenCalled();
});
test("each failed scheduled job is its own alert", async () => {
  for (const job of ["checkout", "refund", "notification", "recent_refund"] as const) reportIncident({ kind: "scheduled_job_failed", job });
  await flushIncidents();
  expect(post).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(post.mock.calls)).toContain("*Job:* recent_refund");
});
test("every literal AppError code in app/ and lib/ is on the alert list", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { APP_ERROR_CODES } = await import("../../lib/server/incidents");
  const found = new Set<string>();
  for (const root of ["app", "lib"]) {
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
      for (const [, code] of readFileSync(`${root}/${file}`, "utf8").matchAll(/new AppError\(\s*["'`]([^"'`]+)["'`]/g)) found.add(code);
    }
  }
  const guestErrors = readFileSync("lib/server/checkout.ts", "utf8").split("export const expectedReservationErrors")[1].split("};")[0];
  const expectedGuestCodes = new Set([...guestErrors.matchAll(/^  (\w+):/gm)].map(match => match[1]));
  expect([...found].filter(code => !APP_ERROR_CODES.has(code) && !expectedGuestCodes.has(code))).toEqual([]);
  expect(found.size).toBeGreaterThan(10);
});
test("fourth review: a spoofed AppError name or a custom class cannot smuggle a code", async () => {
  const spoofed = Object.assign(new Error(), { constructor: { name: "AppError" }, code: "private_plate" });
  class Custom extends Error { get code() { return "secretplate"; } }
  reportIncident({ kind: "guest_checkout_failed", error: spoofed });
  reportIncident({ kind: "guest_checkout_failed", error: new Custom() });
  await flushIncidents();
  const all = JSON.stringify([log.mock.calls, post.mock.calls]);
  expect(all).not.toMatch(/private_plate|secretplate|appCode/);
});
test("exhausted notification causes fingerprint separately", async () => {
  for (const responseCode of [450, 535]) {
    reportIncident({ kind: "notification_gave_up", error: Object.assign(new Error(), { responseCode, command: "AUTH PLAIN" }) }); await flushIncidents();
  }
  expect(post).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(post.mock.calls)).toContain("responseCode=535");
});
