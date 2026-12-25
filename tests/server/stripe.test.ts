import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { PaymentsForm } from "../../components/staff/settings/payments-form";
import { savePaymentAccount } from "../../app/staff/(app)/settings/payment-actions";
import { reportIncident } from "../../lib/server/incidents";
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("../../lib/server/auth", () => ({ withStaff: (fn: (staff: {userId: string}) => Promise<unknown>) => fn({userId: "00000000-0000-0000-0000-000000000001"}) }));
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { startDatabase } from "../db/harness";
import { withProperty, useTestProperty } from "../../lib/db";
import { getStripe, stripeIdempotencyKey } from "../../lib/server/stripe";
import { getStripeAccount, saveStripeAccount, ensureStripeWebhookEndpoint, readStripeWebhookSecret } from "../../lib/server/stripe-account";
import { seedStripeAccount } from "../../scripts/setup-supabase";
import { separationProblems } from "../../scripts/property-separation";
import { TERMS_VERSION } from "@/components/guest/quote-confirmation";

let db: Awaited<ReturnType<typeof startDatabase>>;
const staffId = "00000000-0000-0000-0000-000000000001";
beforeAll(async () => {
  db = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
  vi.stubEnv("MAIL_SECRET_KEY", "stripe encryption secret for isolated tests");
  useTestProperty(1);
});
afterAll(async () => { await db?.stop(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, init) => Response.json({ id: new Headers(init?.headers).get("authorization")?.includes("target") || new Headers(init?.headers).get("authorization")?.match(/second|property_two/) ? "acct_second" : "we_test", charges_enabled: true, secret: "whsec_registered_test", deleted: true })));
  await db.ownerPool.query("DELETE FROM stripe_accounts; DELETE FROM audit_events WHERE action='stripe_account_saved'");
});
afterEach(() => vi.unstubAllGlobals());

test("properties send their own key, rotate cached clients and keep status free of keys", async () => {
  vi.unstubAllGlobals();
  const requests: { authorization?: string; url?: string }[] = [];
  const fake = createServer((request, response) => {
    requests.push({ authorization: request.headers.authorization, url: request.url });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/v1/account" ? {id: request.headers.authorization?.match(/second|property_two/) ? "acct_second" : "acct_first", charges_enabled:true} : request.url?.includes("webhook_endpoints") ? { id: "we_test", charges_enabled: true, secret: "whsec_registered_test", deleted: true } : { id: "cs_example", charges_enabled: true }));
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const address = fake.address();
  if (!address || typeof address === "string") throw new Error("Fake Stripe did not listen.");
  vi.stubEnv("STRIPE_API_BASE", `http://127.0.0.1:${address.port}/v1`);
  try {
    await withProperty(1, () => saveStripeAccount({ secretKey: "sk_test_first" }, staffId));
    await withProperty(101, () => saveStripeAccount({ secretKey: "rk_test_second" }, staffId));
    for (const [property, key] of [[1, "sk_test_first"], [101, "rk_test_second"], [1, "sk_test_rotated"]] as const) {
      await withProperty(property, async () => {
        if (key === "sk_test_rotated") await saveStripeAccount({ secretKey: key }, staffId);
        await (await getStripe()).checkout.sessions.retrieve("cs_example");
        expect(requests.at(-1)).toEqual({ authorization: `Bearer ${key}`, url: "/v1/checkout/sessions/cs_example" });
        expect(await getStripeAccount()).toMatchObject({ propertyId: property, chargesEnabled: true });
        expect(JSON.stringify(await getStripeAccount())).not.toContain(key);
      });
    }
    expect(requests.filter(r => r.url?.includes("checkout/sessions"))).toHaveLength(3);
  } finally { await new Promise<void>((resolve, reject) => fake.close(error => error ? reject(error) : resolve())); }

});

test("a credential copied to another property cannot decrypt", async () => {
  await withProperty(1, () => saveStripeAccount({ secretKey: "sk_test_copy_source" }, staffId));
  await withProperty(101, () => saveStripeAccount({ secretKey: "sk_test_copy_target" }, staffId));
  await db.ownerPool.query("UPDATE stripe_accounts SET secret_key_ciphertext=(SELECT secret_key_ciphertext FROM stripe_accounts WHERE property_id=1) WHERE property_id=101");
  await expect(withProperty(101, () => getStripe())).rejects.toMatchObject({ code: "configuration_error" });
});

test("idempotency keys for the same order differ by property and keep legacy retries stable", async () => {
  const first = await withProperty(1, async () => stripeIdempotencyKey("checkout:same-order"));
  const second = await withProperty(101, async () => stripeIdempotencyKey("checkout:same-order"));
  expect(first).toBe("checkout:same-order");
  expect(second).toBe("property:101:checkout:same-order");
});

test("setup copies the environment key once without overwriting it", async () => {
  await db.ownerPool.query("DELETE FROM stripe_accounts WHERE property_id=1");
  const env = { STRIPE_SECRET_KEY: "sk_test_seeded", MAIL_SECRET_KEY: process.env.MAIL_SECRET_KEY, STRIPE_API_BASE: process.env.STRIPE_API_BASE };
  const client = await db.ownerPool.connect();
  try { await seedStripeAccount(client, env); } finally { client.release(); }
  const first = (await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows;
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({charges_enabled:true, details_reason:null, stripe_account_id:"we_test"});
  const retry = await db.ownerPool.connect();
  try { await seedStripeAccount(retry, env); const log = vi.fn(); await seedStripeAccount(retry, { ...env, STRIPE_SECRET_KEY: "sk_test_replacement" }, log); expect(log).toHaveBeenCalledWith("Property 1 keeps the Stripe key saved in its Settings. To change it, paste the new key there."); } finally { retry.release(); }
  expect((await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows).toEqual(first);
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example", charges_enabled: true, secret: "whsec_registered_test" }));
  vi.stubGlobal("fetch", fetchStripe);
  await (await getStripe()).checkout.sessions.retrieve("cs_example");
  expect(new Headers(fetchStripe.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer sk_test_seeded");
  expect((await db.ownerPool.query("SELECT property_id,permit_id,actor,action FROM audit_events WHERE action='stripe_account_saved'")).rows)
    .toEqual([{ property_id: 1, permit_id: null, actor: "system", action: "stripe_account_saved" }]);
});

test.each(["sk_test_synthetic", "rk_test_synthetic", "sk_live_synthetic", "rk_live_synthetic"])("key %s uses the real Stripe API by default", async secretKey => {
  vi.stubEnv("STRIPE_API_BASE", "");
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example", charges_enabled: true, secret: "whsec_registered_test" }));
  vi.stubGlobal("fetch", fetchStripe);
  await saveStripeAccount({ secretKey }, staffId);
  await (await getStripe()).checkout.sessions.retrieve("cs_example");
  expect(String(fetchStripe.mock.calls.at(-1)![0])).toBe("https://api.stripe.com/v1/checkout/sessions/cs_example");
  expect(new Headers(fetchStripe.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${secretKey}`);
});

test.each(["sk_live_synthetic", "rk_live_synthetic"])("live key %s cannot use an API override", async secretKey => {
  const fetchStripe = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchStripe);
  await expect(saveStripeAccount({ secretKey }, staffId)).rejects.toMatchObject({ code: "configuration_error" });
  expect(fetchStripe).not.toHaveBeenCalled();
});

test.each(["pk_test_invalid", "", "sk_test_"])("invalid key %s is refused without leaking it", async secretKey => {
  await expect(saveStripeAccount({ secretKey }, staffId)).rejects.toMatchObject({ code: "invalid_input" });
});

test("new credentials obey property separation and public exposure rules", async () => {
  const client = await db.ownerPool.connect();
  try { expect(await separationProblems(client)).toEqual([]); } finally { client.release(); }
  for (const role of ["anon", "authenticated"]) {
    expect((await db.ownerPool.query("SELECT has_table_privilege($1,'stripe_accounts','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
  }
  await expect(db.pool.query("INSERT INTO audit_events(actor,action) VALUES ('system','cancel')")).rejects.toMatchObject({ code: "23514" });
});

test("saving a key atomically writes a property audit event", async () => {
  await db.pool.query("DELETE FROM audit_events WHERE action='stripe_account_saved'");
  await saveStripeAccount({secretKey:"sk_test_audit"}, staffId);
  expect((await db.pool.query("SELECT permit_id,actor,action,details FROM audit_events WHERE action='stripe_account_saved'")).rows)
    .toEqual([{permit_id:null,actor:staffId,action:"stripe_account_saved",details:{}}]);
});


test("endpoint registration binds its encrypted secret and replaces the old account endpoint", async () => {
  const { ensureStripeWebhookEndpoint, readStripeWebhookSecret } = await import("../../lib/server/stripe-account");
  const { accountEncryptionKey, decryptAccountSecret } = await import("../../lib/server/account-cipher");
  const requests: { url: string; method?: string; authorization: string | null; body: string }[] = [];
  const endpoints = new Set<string>();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url).endsWith("/v1/account")) return Response.json({ id: new Headers(init?.headers).get("authorization") === "Bearer sk_test_old_endpoint" ? "acct_old" : "acct_new", charges_enabled: true });
    requests.push({ url: String(url), method: init?.method, authorization: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
    if (init?.method === "GET") return Response.json({id:String(url).split("/").at(-1),url:"https://parking.example/api/stripe/webhook/other-101"});
    if (init?.method === "DELETE") { endpoints.delete(String(url).split("/").at(-1)!); return Response.json({ deleted: true }); }
    const id = `we_${requests.length}`; endpoints.add(id);
    return Response.json({ id, secret: "whsec_bound_property" });
  }));
  await withProperty(101, async () => {
    await saveStripeAccount({ secretKey: "sk_test_old_endpoint" }, staffId);
    await ensureStripeWebhookEndpoint();
    expect(requests.filter(request => request.method !== "GET")).toHaveLength(1);
    expect(new URLSearchParams(requests[0].body).get("url")).toBe("https://parking.example/api/stripe/webhook/other-101");
    expect(await readStripeWebhookSecret()).toBe("whsec_bound_property");
    const { rows: [saved] } = await db.ownerPool.query("SELECT webhook_endpoint_id,webhook_secret_ciphertext FROM stripe_accounts WHERE property_id=101");
    expect(saved.webhook_endpoint_id).toBe("we_1");
    expect(saved.webhook_secret_ciphertext).not.toContain("whsec_bound_property");
    expect(() => decryptAccountSecret(saved.webhook_secret_ciphertext, "stripe:1:webhook-secret", accountEncryptionKey(process.env.MAIL_SECRET_KEY!))).toThrow();
    await saveStripeAccount({ secretKey: "sk_test_new_endpoint" }, staffId);
    expect(endpoints.size).toBe(1);
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", authorization: "Bearer sk_test_old_endpoint" });
    expect(requests.at(-1)!.url).toContain("/webhook_endpoints/we_1");
  });
});


test("valid test key saves verified readiness, renders safe settings and returns no key", async () => {
  const key = "sk_test_staff_pasted_key";
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => Response.json(
    String(url).endsWith("/v1/account") ? { id: "acct_verified", charges_enabled: true, requirements: { disabled_reason: null } }
      : { id: "we_verified", secret: "whsec_verified" })));
  const form = new FormData(); form.set("secretKey", key); form.set("chargesEnabled", "false");
  const result = await savePaymentAccount(form);
  expect(result).toMatchObject({ok:true, data:{livemode:false,chargesEnabled:true,stripeAccountId:"acct_verified"}});
  expect(JSON.stringify(result)).not.toContain(key);
  const html = renderToStaticMarkup(createElement(PaymentsForm, {account: await getStripeAccount()}));
  expect(html).toContain("Test mode"); expect(html).toContain("Taking payments");
  expect(html).toContain('type="password"'); expect(html).not.toContain(key);
});

test("rejected key saves nothing, gives plain wording and reports no incident", async () => {
  vi.mocked(reportIncident).mockClear();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({error:{type:"invalid_request_error",message:"Invalid API Key provided"}},{status:401})));
  const form = new FormData(); form.set("secretKey", "sk_test_rejected");
  expect(await savePaymentAccount(form)).toEqual({ok:false,error:"Stripe did not accept that key. Copy the secret key from your Stripe dashboard and try again."});
  expect(await getStripeAccount()).toBeNull();
  expect((await db.pool.query("SELECT * FROM audit_events WHERE action='stripe_account_saved'")).rows).toEqual([]);
  expect(reportIncident).not.toHaveBeenCalled();
});

test("disabled account saves Stripe's reason and ignores submitted readiness", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => Response.json(
    String(url).endsWith("/v1/account") ? { id: "acct_disabled", charges_enabled: false, requirements: { disabled_reason: "requirements.past_due" } }
      : { id: "we_disabled", secret: "whsec_disabled" })));
  const form = new FormData(); form.set("secretKey", "rk_test_disabled"); form.set("chargesEnabled", "true"); form.set("detailsReason", "all fine");
  expect(await savePaymentAccount(form)).toMatchObject({ok:true,data:{chargesEnabled:false,detailsReason:"requirements.past_due"}});
});

test.each([
  ["sk_test_not_activated", true],
  ["sk_live_not_activated", false],
])("an account Stripe has not activated yet takes payments with %s: %s", async (key, takesPayments) => {
  // A new Stripe account reports charges_enabled false with no disabled reason until it is activated for live payments.
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => Response.json(
    String(url).endsWith("/v1/account") ? { id: "acct_new", charges_enabled: false, requirements: { disabled_reason: null } }
      : { id: "we_new", secret: "whsec_new" })));
  vi.stubEnv("STRIPE_API_BASE", ""); // Live keys refuse a test API base.
  const form = new FormData(); form.set("secretKey", key);
  expect(await savePaymentAccount(form)).toMatchObject({ ok: true, data: { chargesEnabled: takesPayments } });
});

test("saving property two leaves property one's entire account row unchanged", async () => {
  await withProperty(1, () => saveStripeAccount({secretKey:"sk_test_property_one"},staffId));
  const before = (await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows;
  await withProperty(101, () => saveStripeAccount({secretKey:"rk_test_property_two"},staffId));
  expect((await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows).toEqual(before);
  expect(await withProperty(101, getStripeAccount)).toMatchObject({propertyId:101});
});

test("live readiness renders Live without rendering a saved key", () => {
  const html = renderToStaticMarkup(createElement(PaymentsForm, {account:{propertyId:1,livemode:true,stripeAccountId:"acct_live",chargesEnabled:true,detailsReason:null,updatedAt:"2026-12-21T00:00:00Z"}}));
  expect(html).toContain("Live"); expect(html).toContain("Taking payments");
  expect(html).not.toContain("Test mode");
});


test("seed refuses a rejected key with plain wording and stores nothing", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({error:{type:"invalid_request_error",message:"bad key"}}, {status:401})));
  const client = await db.ownerPool.connect();
  try { await expect(seedStripeAccount(client, {STRIPE_SECRET_KEY:"sk_test_rejected",MAIL_SECRET_KEY:process.env.MAIL_SECRET_KEY,STRIPE_API_BASE:process.env.STRIPE_API_BASE})).rejects.toThrow("Stripe could not verify the payment key"); }
  finally { client.release(); }
  expect(await getStripeAccount()).toBeNull();
});

test("seed stores disabled readiness and reason returned by Stripe", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({id:"acct_seed",charges_enabled:false,requirements:{disabled_reason:"requirements.past_due"}})));
  const client = await db.ownerPool.connect();
  try { await seedStripeAccount(client, {STRIPE_SECRET_KEY:"sk_test_disabled",MAIL_SECRET_KEY:process.env.MAIL_SECRET_KEY,STRIPE_API_BASE:process.env.STRIPE_API_BASE}); }
  finally { client.release(); }
  expect(await getStripeAccount()).toMatchObject({chargesEnabled:false,detailsReason:"requirements.past_due",stripeAccountId:"acct_seed"});
});

test("concurrent key replacement keeps the winning endpoint and deletes the losing endpoint", async () => {
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const deleted: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url).endsWith("/account")) return Response.json({id:"acct_test",charges_enabled:true});
    if (init?.method === "DELETE") { deleted.push(String(url).split("/").at(-1)!); return Response.json({deleted:true}); }
    const a = new Headers(init?.headers).get("authorization") === "Bearer sk_test_race_a";
    if (a) { started(); await paused; }
    return Response.json({id:a ? "we_a" : "we_b",secret:a ? "whsec_a" : "whsec_b"});
  }));
  const a = saveStripeAccount({secretKey:"sk_test_race_a"},staffId);
  await waiting;
  try { await saveStripeAccount({secretKey:"sk_test_race_b"},staffId); } finally { release(); }
  await a;
  expect(await readStripeWebhookSecret()).toBe("whsec_b");
  expect((await db.pool.query("SELECT webhook_endpoint_id FROM stripe_accounts")).rows[0].webhook_endpoint_id).toBe("we_b");
  expect(deleted).toContain("we_a");
});

test("retry after endpoint persistence failure reuses the Stripe endpoint", async () => {
  const endpoints = new Map<string,string>();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url).endsWith("/account")) return Response.json({id:"acct_retry",charges_enabled:true});
    if (init?.method === "GET") return Response.json({id:"we_0",url:"https://parking.example/api/stripe/webhook/sense28",enabled_events:["account.updated"]});
    const key = new Headers(init?.headers).get("idempotency-key")!;
    if (!endpoints.has(key)) endpoints.set(key, `we_${endpoints.size}`);
    return Response.json({id:endpoints.get(key),secret:"whsec_retry"});
  }));
  await db.ownerPool.query("CREATE FUNCTION fail_webhook_save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.webhook_endpoint_id IS NOT NULL THEN RAISE EXCEPTION 'simulated crash'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_webhook_save BEFORE UPDATE ON stripe_accounts FOR EACH ROW EXECUTE FUNCTION fail_webhook_save()");
  try { expect(await saveStripeAccount({secretKey:"sk_test_retry"},staffId)).toMatchObject({chargesEnabled:false,detailsReason:"Webhook not registered yet"}); }
  finally { await db.ownerPool.query("DROP TRIGGER fail_webhook_save ON stripe_accounts; DROP FUNCTION fail_webhook_save()"); }
  await saveStripeAccount({secretKey:"sk_test_retry"},staffId);
  expect(endpoints.size).toBe(1);
  expect(await readStripeWebhookSecret()).toBe("whsec_retry");
});

test("old endpoint deletion failure preserves the new working key and reports once", async () => {
  await saveStripeAccount({secretKey:"sk_test_cleanup_old"},staffId);
  vi.mocked(reportIncident).mockClear();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === "DELETE") return Response.json({error:{type:"api_error",message:"unavailable"}},{status:500});
    if (String(url).includes("/webhook_endpoints?")) return Response.json({object:"list",has_more:false,data:[]});
    return Response.json(String(url).endsWith("/account") ? {id:"acct_new",charges_enabled:true} : {id:"we_new",secret:"whsec_new",url:"https://parking.example/api/stripe/webhook/avant"});
  }));
  await expect(saveStripeAccount({secretKey:"sk_test_cleanup_new"},staffId)).resolves.toMatchObject({stripeAccountId:"acct_new"});
  expect(await readStripeWebhookSecret()).toBe("whsec_new");
  expect(reportIncident).toHaveBeenCalledTimes(1);
  expect((await db.pool.query("SELECT property_id,details FROM audit_events WHERE details ? 'webhookCleanupFailed'")).rows).toEqual([{property_id:1,details:{webhookCleanupFailed:"we_test"}}]);
});

test("existing webhook follows a changed site domain", async () => {
  await saveStripeAccount({secretKey:"sk_test_domain"},staffId);
  let address = "https://parking.example/api/stripe/webhook/avant";
  const updates: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    if (init?.method === "POST") { address = new URLSearchParams(String(init.body)).get("url")!; updates.push(address); }
    return Response.json({id:"we_test",url:address});
  }));
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://new.example/path");
  await ensureStripeWebhookEndpoint();
  await ensureStripeWebhookEndpoint();
  expect(updates).toEqual(["https://new.example/api/stripe/webhook/sense28"]);
});


test("concurrent saves of the same key keep their shared idempotent endpoint", async () => {
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  let creates = 0;
  const deleted: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url).endsWith("/account")) return Response.json({id:"acct_same",charges_enabled:true});
    if (init?.method === "DELETE") { deleted.push(String(url)); return Response.json({deleted:true}); }
    if (++creates === 1) { started(); await paused; }
    return Response.json({id:"we_shared",secret:"whsec_shared"});
  }));
  const first = saveStripeAccount({secretKey:"sk_test_same"},staffId);
  await waiting;
  try { await saveStripeAccount({secretKey:"sk_test_same"},staffId); } finally { release(); }
  await first;
  expect(await readStripeWebhookSecret()).toBe("whsec_shared");
  expect(deleted).toEqual([]);
});


test("Settings explains the permanent account rule and webhook repair", () => {
  const html = renderToStaticMarkup(createElement(PaymentsForm, { account: {propertyId:1,livemode:false,stripeAccountId:"acct_old",chargesEnabled:false,detailsReason:"Webhook not registered yet",updatedAt:"2026-01-01"} }));
  expect(html).toContain("After the first Stripe order");
  expect(html).toContain("Contact support to switch accounts.");
  expect(html).toContain("Not taking payments");
  expect(html).toContain("We retry within five minutes");
});


test("guests cannot start checkout after webhook registration fails", async () => {
  const { startCheckout } = await import("../../lib/server/checkout");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async url => String(url).endsWith("/account")
    ? Response.json({id:"acct_paused",charges_enabled:true})
    : Response.json({error:{type:"api_error",message:"Unavailable"}},{status:503})));
  await saveStripeAccount({secretKey:"sk_test_paused"},staffId);
  await expect(startCheckout({plate:"TEST1",make:"Toyota",email:"guest@example.com",mode:"hourly",quantity:60}, TERMS_VERSION)).rejects.toMatchObject({code:"payments_not_configured"});
});
