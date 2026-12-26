import { flushIncidents, resetIncidentLimits } from "../../lib/server/incidents";
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../lib/server/auth", async () => {
  const { withProperty } = await import("../../lib/db");
  const staff = {userId:"00000000-0000-4000-8000-000000000001",email:"staff@example.test",propertyId:1};
  return { requireStaff: async () => staff, withStaff: (fn: (s: typeof staff) => Promise<unknown>) => withProperty(1, () => fn(staff)) };
});
import { correctVehicle } from "../../app/staff/actions";
import { saveSettings } from "../../app/staff/(app)/settings/actions";
import { query, useTestProperty } from "../../lib/db";
import { beforeAll, afterAll, beforeEach, expect, test, vi } from "vitest";
import { startDatabase } from "./harness";
import { startFakeSlack } from "../e2e/local-stack";
import { definitions, reportIncident, type Kind } from "../../lib/server/incidents";
let database: Awaited<ReturnType<typeof startDatabase>>;
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
const log = vi.spyOn(console, "error").mockImplementation(() => {});
const id = "00000000-0000-4000-8000-000000000001";
beforeAll(async () => {
  database = await startDatabase();
  slack = await startFakeSlack();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${database.pool.options.port}/postgres`); useTestProperty(1);
  vi.stubEnv("SLACK_ALERT_WEBHOOK_URL", slack.url);
  await database.pool.query("UPDATE properties SET name='Incident Test Hotel'");
});
beforeEach(async () => {
  await flushIncidents();
  resetIncidentLimits();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 31 * 60_000);
  await database.pool.query("TRUNCATE incident_alert_limits");
  slack.messages.length = 0;
  slack.state.status = 200;
  slack.state.hang = false;
  log.mockClear();
});
afterAll(async () => {
  await slack?.stop(); await database?.stop();
  log.mockRestore(); vi.unstubAllEnvs(); vi.useRealTimers();
});
const kinds: Kind[] = ["guest_checkout_failed", "payment_settlement_failed", "stripe_webhook_failed", "scheduled_job_failed", "staff_mutation_failed", "settings_save_failed",
  "checkout_expiry_failed", "checkout_missing", "mail_delivery_failed", "notification_job_failed",
  "notification_gave_up", "unexpected_request_error", "database_connection_failed"];
test.each(kinds)("serializes only allowed context for %s", async kind => {
  reportIncident({kind, orderId: id, error: new Error("distinctive-guest@example.test PRIVATEPLATE card=4242424242424242")});
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  expect(slack.messages[0].text).toContain("Incident Test Hotel");
  const { title, severity, meaning, action, money } = definitions[kind];
  const lines = slack.messages[0].text.split("\n");
  expect(lines.slice(0, money ? 4 : 3)).toEqual([
    `Incident Test Hotel \u00b7 ${title} (${severity})`,
    ...(money ? ["*Guest:* could not be read"] : []),
    `*Means:* ${meaning}`,
    `*Do:* ${action}`,
  ]);
  expect(slack.messages[0].text).toContain(`*Related IDs:* propertyId=1, orderId=${id}`);
  expect(log).toHaveBeenCalledTimes(1);
  const all = JSON.stringify([slack.messages, log.mock.calls]);
  expect(all).not.toContain("distinctive-guest"); expect(all).not.toContain("PRIVATEPLATE");
  expect(all).not.toContain("4242424242424242");
});
async function addGuestOrder(orderStatus: string, permitStatus: string) {
  const { rows: [order] } = await database.pool.query<{ id: string; permit_id: string }>(`
    WITH permit AS (
      INSERT INTO permits(plate,make,email,mode,status,source,starts_at,ends_at)
      VALUES('PRIVATEPLATE','Private Make','guest@example.test','hourly',$1,'online',now(),now()+interval '1 hour')
      RETURNING id,ends_at
    )
    INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,terms_version,terms_accepted_at)
    SELECT id,'initial','stripe',60,'hourly',1200,1200,ends_at,$2,'test',now() FROM permit RETURNING id,permit_id
  `, [permitStatus, orderStatus]);
  return order;
}

test.each([
  ["paid", "active", "charged $12.00 \u00b7 permit active"],
  ["refund_due", "void", "charged $12.00 \u00b7 permit void"],
  ["void", "void", "order voided \u00b7 permit void"],
  ["pending", "pending", "payment not confirmed \u00b7 permit pending"],
])("guest outcome for a %s order", async (orderStatus, permitStatus, outcome) => {
  const order = await addGuestOrder(orderStatus, permitStatus);
  reportIncident({ kind: "payment_settlement_failed", orderId: order.id, permitId: order.permit_id });
  await flushIncidents();
  expect(slack.messages[0].text.split("\n").slice(0, 2)).toEqual([
    "Incident Test Hotel \u00b7 Payment return settlement failed (error)",
    `*Guest:* ${outcome}`,
  ]);
  expect(slack.messages[0].text).not.toMatch(/PRIVATEPLATE|Private Make|guest@example.test/);
});

test("guest outcome reports a failed refund", async () => {
  const order = await addGuestOrder("paid", "active");
  const { rows: [{ id: refundId }] } = await database.pool.query(`
    INSERT INTO refunds(order_id,amount_cents,status,reason) VALUES($1,1200,'failed','Private refund reason') RETURNING id
  `, [order.id]);
  reportIncident({ kind: "refund_failed", refundId });
  await flushIncidents();
  expect(slack.messages[0].text.split("\n")[1]).toBe("*Guest:* refund of $12.00 failed");
  expect(slack.messages[0].text).not.toContain("Private refund reason");
});

test("guest outcome cannot read a paid order from another property", async () => {
  const { rows: [{ id: orderId }] } = await database.ownerPool.query("SELECT id FROM orders WHERE property_id=101 LIMIT 1");
  reportIncident({ kind: "payment_settlement_failed", orderId });
  await flushIncidents();
  expect(slack.messages[0].text.split("\n")[1]).toBe("*Guest:* could not be read");
});

test.each([false, true])("two concurrent skips are counted and the next alert resets the count (local cache=%s)", async useCache => {
  const incident = { kind: "scheduled_job_failed" } as const;
  reportIncident(incident);
  await flushIncidents();
  if (!useCache) resetIncidentLimits();
  await Promise.all([reportIncident(incident), reportIncident(incident)]);
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  expect((await database.ownerPool.query("SELECT suppressed_count FROM incident_alert_limits")).rows)
    .toEqual([{ suppressed_count: 2 }]);

  async function advanceWindow() {
    await database.ownerPool.query("UPDATE incident_alert_limits SET last_posted_at=now()-interval '31 minutes'");
    vi.setSystemTime(Date.now() + 31 * 60_000);
  }
  await advanceWindow();
  reportIncident(incident);
  await flushIncidents();
  expect(slack.messages[1].text).toContain("*Seen:* 2 more times since the last alert");
  expect((await database.ownerPool.query("SELECT suppressed_count FROM incident_alert_limits")).rows)
    .toEqual([{ suppressed_count: 0 }]);
  await advanceWindow();
  reportIncident(incident);
  await flushIncidents();
  expect(slack.messages[2].text).not.toContain("*Seen:*");
});
test("shared database limit admits only one concurrent alert and opens after thirty minutes", async () => {
  const incident = {kind: "scheduled_job_failed", orderId: id} as const;
  await Promise.all([reportIncident(incident), reportIncident(incident)]);
  await flushIncidents();
  expect(slack.messages).toHaveLength(1); expect(log).toHaveBeenCalledTimes(2);
  await database.ownerPool.query("UPDATE incident_alert_limits SET last_posted_at=now()-interval '31 minutes'");
  vi.setSystemTime(Date.now() + 31 * 60_000);
  reportIncident(incident); await flushIncidents(); expect(slack.messages).toHaveLength(2);
});
test.each([false,true])("Slack failure never rejects (hanging=%s)", async hang => {
  slack.state.status=503; slack.state.hang=hang;
  reportIncident({kind:"scheduled_job_failed", error: new TypeError()});
  await flushIncidents();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("incident_delivery_failed"));
});

test("systemic failure ignores order IDs but separates provider codes", async () => {
  const error = Object.assign(new Error("distinctive-guest@example.test PRIVATEPLATE"), { code: "api_key_expired" });
  reportIncident({kind:"scheduled_job_failed",orderId:id,error});
  reportIncident({kind:"scheduled_job_failed",orderId:"00000000-0000-4000-8000-000000000002",error});
  await flushIncidents();
  expect(slack.messages).toHaveLength(1);
  error.code = "rate_limit";
  reportIncident({kind:"scheduled_job_failed",orderId:id,error});
  await flushIncidents();
  expect(slack.messages).toHaveLength(2);
});
test("real pg SQLSTATE class is safe structured context", async () => {
  const error = await database.pool.query("select 'distinctive-guest@example.test PRIVATEPLATE'::integer").catch(error => error);
  reportIncident({kind:"scheduled_job_failed",error});
  await flushIncidents();
  expect(slack.messages[0].text).toContain("sqlstateClass=22");
  expect(JSON.stringify([slack.messages,log.mock.calls])).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
});

test("staff_mutation_failed from a real database refusal", async () => {
  await database.ownerPool.query(`CREATE FUNCTION incident_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'distinctive-guest@example.test PRIVATEPLATE' USING ERRCODE='XX000'; END $$`);
  await database.ownerPool.query("CREATE TRIGGER incident_refuse BEFORE UPDATE ON permits FOR EACH ROW EXECUTE FUNCTION incident_refuse()");
  try {
    const {rows:[permit]} = await database.pool.query("INSERT INTO permits(make,plate,email,mode,status,source,starts_at,ends_at) VALUES('Toyota','PRIVATEPLATE','distinctive-guest@example.test','hourly','active','online',now(),now()+interval '1 hour') RETURNING id");
    await correctVehicle(permit.id,{plate:"ABC123",make:"Toyota"});
    await flushIncidents();
  expect(slack.messages).toHaveLength(1);
    expect(slack.messages[0].text).toContain(definitions.staff_mutation_failed.title);
    expect(slack.messages[0].text).toContain(permit.id);
    expect(slack.messages[0].text).toContain("Incident Test Hotel");
    expect(JSON.stringify([slack.messages,log.mock.calls])).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
  } finally {
    await database.ownerPool.query("DROP TRIGGER incident_refuse ON permits; DROP FUNCTION incident_refuse()");
  }
});
test("settings_save_failed from a real database refusal", async () => {
  await database.ownerPool.query(`CREATE FUNCTION incident_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'distinctive-guest@example.test PRIVATEPLATE' USING ERRCODE='XX000'; END $$`);
  await database.ownerPool.query("CREATE TRIGGER incident_refuse BEFORE UPDATE ON settings FOR EACH ROW EXECUTE FUNCTION incident_refuse()");
  try {
    const form = new FormData();
    for (const [key,value] of Object.entries({capacity:"20",timezone:"America/New_York",checkoutTime:"11:00",hourlyRateCents:"3",nightlyRateCents:"20",hourlyEnabled:"on",overnightEnabled:"on",hourlyMaxHours:"2",overnightDurations:"1,2",reminderMinutes:"15"})) form.set(key,value);
    expect(await saveSettings(form)).toMatchObject({ok:false, error:"Settings could not be saved. Try again."});
    await flushIncidents();
    expect(slack.messages).toHaveLength(1);
    expect(slack.messages[0].text).toContain(definitions.settings_save_failed.title);
    expect(slack.messages[0].text).toContain("Incident Test Hotel");
    expect(JSON.stringify([slack.messages,log.mock.calls])).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
  } finally { await database.ownerPool.query("DROP TRIGGER incident_refuse ON settings; DROP FUNCTION incident_refuse()"); }
});
test("database_connection_failed from a terminated real idle pool client", async () => {
  const [client] = await query<{pid:number}>("SELECT pg_backend_pid() AS pid");
  await database.ownerPool.query("SELECT pg_terminate_backend($1)",[client.pid]);
  await vi.waitFor(() => expect(slack.messages).toHaveLength(1));
  await flushIncidents();
  expect(slack.messages[0].text).toContain(definitions.database_connection_failed.title);
  expect(slack.messages[0].text).toContain("Incident Test Hotel");
  expect(JSON.stringify([slack.messages,log.mock.calls])).not.toMatch(/distinctive-guest|PRIVATEPLATE/);
});
