import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import Stripe from "stripe";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import { transaction } from "../../lib/sqlite";
import { reserveGuestPermit } from "../../lib/server/booking";
import { useTestProperty } from "../../lib/db";
import * as stripeAccounts from "../../lib/server/stripe-account";
import { startCheckout } from "../../lib/server/checkout";
import { saveStripeAccount, runStripeAccountJob, getStripeAccount, ensureStripeWebhookEndpoint } from "../../lib/server/stripe-account";
import { receiveWebhook } from "../../app/api/stripe/webhook/handler";
import { reportIncident } from "../../lib/server/incidents";
vi.mock("../../lib/server/incidents", () => ({ reportIncident: vi.fn() }));
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
const query = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => sql.query<T>(text, params).rows;
let calls: {url: string; method: string; body: URLSearchParams; key: string | null; authorization: string | null}[];
let enabled = true;
let accountId = "acct_convergence";
let endpointDisabled = false;
let replayDeleted = false;
let creates = 0;
let webhookFails = false;
let listed: { id: string; url: string }[] = [];
vi.mock(import("../../lib/server/mail-account"), async (importOriginal) => ({ ...await importOriginal(), sendAccountEmail: vi.fn().mockResolvedValue(undefined) }));
import { sendAccountEmail } from "../../lib/server/mail-account";
import { TERMS_VERSION } from "@/components/guest/quote-confirmation";
beforeAll(async () => {
 vi.stubEnv("MAIL_SECRET_KEY", "stripe convergence isolated test secret");
 vi.stubEnv("PERMIT_LINK_SECRET", "stripe convergence permit secret");
 vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
 useTestProperty(1);
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterEach(() => { sql.close(); db.stop(); });
beforeEach(async () => {
 db = startDatabase();
 sql = openSql(db.file);
 webhookFails=false; listed=[]; vi.stubEnv("SMTP_KEY", undefined); vi.mocked(sendAccountEmail).mockClear();
 calls=[]; enabled=true; accountId="acct_convergence"; endpointDisabled=false; replayDeleted=false; creates=0; vi.mocked(reportIncident).mockClear();
 vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
 vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
  const request={url:String(url),method:init?.method ?? "GET",body:new URLSearchParams(String(init?.body ?? "")),key:new Headers(init?.headers).get("idempotency-key"),authorization:new Headers(init?.headers).get("authorization")}; calls.push(request);
  if (request.url.endsWith("/account")) return Response.json({id:accountId,charges_enabled:enabled,requirements:{disabled_reason:enabled ? null : "requirements.past_due"}});
  if (request.method === "POST" && request.url.endsWith("/checkout/sessions")) return Response.json({id:"cs_convergence",url:"https://checkout.example/session"});
  if (request.method === "POST" && request.url.endsWith("/webhook_endpoints")) {
   if (webhookFails) return Response.json({error:{type:"api_error",message:"Unavailable"}},{status:503});
   creates++; return Response.json({id:replayDeleted && creates===1 ? "we_deleted" : "we_current",secret:"whsec_convergence"});
  }
  if (request.method === "GET" && request.url.includes("/webhook_endpoints?")) return Response.json({object:"list",has_more:false,data:listed});
  if (request.url.endsWith("/we_deleted")) return Response.json({error:{type:"invalid_request_error",code:"resource_missing",message:"No endpoint"}},{status:404});
  return Response.json({id:"we_current",status:endpointDisabled ? "disabled" : "enabled",url:"https://parking.example/api/stripe/webhook/sense28",enabled_events:["account.updated"]});
 }));
});
const save=()=>saveStripeAccount({secretKey:"sk_test_convergence"},"00000000-0000-0000-0000-000000000001");
const event=(type:string, object:unknown)=>{
 const payload=JSON.stringify({id:"evt_convergence",type,data:{object}});
 return receiveWebhook(new Request("https://parking.example/hook",{method:"POST",body:payload,headers:{"stripe-signature":new Stripe("sk_test_signer").webhooks.generateTestHeaderString({payload,secret:"whsec_test"})}}),"whsec_test");
};
const site="https://parking.example/api/stripe/webhook/sense28";
const deleted=()=>calls.filter(c=>c.method==="DELETE").map(c=>c.url.split("/").at(-1));
test("saving deletes this property's orphaned endpoints and nothing else",async()=>{
 listed=[{id:"we_current",url:site},{id:"we_orphan",url:site},{id:"we_other_site",url:"https://other.example/api/stripe/webhook/sense28"},{id:"we_other_property",url:"https://parking.example/api/stripe/webhook/nexo"}];
 await save();
 expect(deleted()).toEqual(["we_orphan"]);
 expect(reportIncident).not.toHaveBeenCalled();
});
test("the scheduled check also deletes orphans left next to a working endpoint",async()=>{
 await save(); calls=[];
 listed=[{id:"we_current",url:site},{id:"we_orphan",url:site}];
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-25200) WHERE property_id=1");
 await runStripeAccountJob(Infinity);
 expect(deleted()).toEqual(["we_orphan"]);
});
test("a failed cleanup reports and still saves the key",async()=>{
 listed=[{id:"we_orphan",url:site}];
 const fetcher=vi.mocked(fetch).getMockImplementation()!;
 vi.mocked(fetch).mockImplementation(async (url, init)=>init?.method==="DELETE" ? Response.json({error:{type:"api_error",message:"Unavailable"}},{status:503}) : fetcher(url, init));
 await save();
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
 expect(reportIncident).toHaveBeenCalledWith(expect.objectContaining({kind:"settings_save_failed"}));
});
test("foreign property checkouts acknowledge without effects",async()=>{
 expect((await event("checkout.session.completed",{id:"cs_foreign",metadata:{order_id:"foreign",property:"101"}})).status).toBe(200);
 expect(reportIncident).not.toHaveBeenCalled();
});
test("account updates persist readiness and report only the restriction transition",async()=>{
 await save();
 expect(calls.find(c=>c.method==="POST" && c.url.endsWith("/webhook_endpoints"))!.body.toString()).toContain("account.updated");
 enabled=false;
 const account={id:"acct_convergence",charges_enabled:false,requirements:{disabled_reason:"requirements.past_due"}};
 expect((await event("account.updated",account)).status).toBe(200);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:false,detailsReason:"requirements.past_due"});
 await event("account.updated",account);
 expect(reportIncident).toHaveBeenCalledTimes(1);
 expect(reportIncident).toHaveBeenCalledWith(expect.objectContaining({kind:"stripe_account_restricted"}));
});
test("scheduled readiness and URL converge and the next minute makes no Stripe request",async()=>{
 await save(); calls=[]; enabled=false;
 vi.stubEnv("NEXT_PUBLIC_SITE_URL","https://new.example");
 await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:false,detailsReason:"requirements.past_due"});
 expect(calls.some(c=>c.body.get("url")==="https://new.example/api/stripe/webhook/sense28")).toBe(true);
 calls=[]; await runStripeAccountJob(Infinity); expect(calls).toEqual([]);
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-25200) WHERE property_id=1");
 enabled=true; await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
});
test("a deleted idempotent create is replaced before persistence",async()=>{
 replayDeleted=true; await save();
 expect(creates).toBe(2);
 expect(calls.filter(c=>c.method==="POST" && c.url.endsWith("/webhook_endpoints"))[1].key).not.toBe(calls.find(c=>c.method==="POST" && c.url.endsWith("/webhook_endpoints"))!.key);
 expect((await query<{webhook_endpoint_id:string}>("SELECT webhook_endpoint_id FROM stripe_accounts"))[0].webhook_endpoint_id).toBe("we_current");
 await ensureStripeWebhookEndpoint();
});


test("webhook failure pauses payments until the minute job repairs the connection",async()=>{
 webhookFails=true;
 expect(await save()).toMatchObject({chargesEnabled:false,detailsReason:"Webhook not registered yet"});
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:false,detailsReason:"Webhook not registered yet"});
 webhookFails=false;
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-301) WHERE property_id=1");
 await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
});

test("changed keys notify every property staff member and email failure cannot block saving",async()=>{
 await sql.query("INSERT INTO main.staff(user_id,email,name,property_id) VALUES ('00000000-0000-0000-0000-000000000001','changer@example.com','Key Changer',1),('00000000-0000-0000-0000-000000000002','other@example.com','Other',1),('00000000-0000-0000-0000-000000000003','foreign@example.com','Foreign',101) ON CONFLICT(user_id) DO UPDATE SET property_id=excluded.property_id,email=excluded.email,name=excluded.name");
 vi.stubEnv("SMTP_LOGIN", "mail"); vi.stubEnv("SMTP_KEY", "test-key"); vi.stubEnv("MAIL_FROM", "sender@example.com");
 vi.mocked(sendAccountEmail).mockRejectedValueOnce(new Error("mail unavailable"));
 expect(await save()).toMatchObject({chargesEnabled:true});
 const messages=vi.mocked(sendAccountEmail).mock.calls.map(([message])=>message);
 expect(messages.map(message=>message.to).sort()).toEqual(["changer@example.com","other@example.com"]);
 for(const message of messages) {
  expect(message.text).toContain("Key Changer <changer@example.com>");
  expect(message.text).toContain("test mode");
  expect(message.text).toContain("After the first Stripe order, this property must keep the same Stripe account. You can replace its key. Contact support to switch accounts.");
 }
 vi.mocked(sendAccountEmail).mockClear(); await save(); expect(sendAccountEmail).not.toHaveBeenCalled();
 await saveStripeAccount({secretKey:"sk_test_changed"},"00000000-0000-0000-0000-000000000001");
 expect(sendAccountEmail).toHaveBeenCalledTimes(2);
});


test("an older restricted account event cannot close a working lot",async()=>{
 await save();
 await event("account.updated",{id:"acct_convergence",charges_enabled:false});
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
 expect(reportIncident).not.toHaveBeenCalled();
});

test("a Stripe account cannot be connected to two properties, even with direct SQL",async()=>{
 await sql.query("INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,updated_at) VALUES(101,'unused',0,'acct_foreign',at(0))");
 accountId="acct_foreign";
 await expect(save()).rejects.toMatchObject({code:"invalid_input",message:"This Stripe account is already connected to Other 101. Each property needs its own Stripe account."});
 expect(await getStripeAccount()).toBeNull();
 expect(reportIncident).not.toHaveBeenCalled();
 expect(() => sql.query("INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id,updated_at) VALUES(1,'unused',0,'acct_foreign',at(0))")).toThrow(expect.objectContaining({code:"SQLITE_CONSTRAINT_UNIQUE"}));
});

test("any Stripe order permanently blocks an account switch but permits key rotation",async()=>{
 await save();
 transaction(tx => reserveGuestPermit(tx, {plate:"LOCK1",make:"Ford",email:"lock@example.com",mode:"hourly",quantity:60,unitRateCents:300,amountCents:300,startsAt:tx.now,endsAt:new Date(Date.parse(tx.now)+3600000).toISOString(),holdUntil:new Date(Date.parse(tx.now)+2160000).toISOString(),termsVersion:TERMS_VERSION}));
 accountId="acct_new";
 await expect(saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001")).rejects.toMatchObject({code:"invalid_input",message:"This property already takes payments through another Stripe account. Contact support to switch."});
 expect(await getStripeAccount()).toMatchObject({stripeAccountId:"acct_convergence"});
 accountId="acct_convergence";
 await expect(saveStripeAccount({secretKey:"sk_test_rotated"},"00000000-0000-0000-0000-000000000001")).resolves.toMatchObject({chargesEnabled:true});
 await query("UPDATE main.orders SET status='void',stripe_session_closed_at=at(0) WHERE status='pending' AND property_id=1");
});

test("a paused lot rechecks readiness and repairs a disabled endpoint after five minutes",async()=>{
 enabled=false; await save();
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-301) WHERE property_id=1");
 enabled=true; endpointDisabled=true; calls=[];
 await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
 expect(calls.some(c=>c.method==='POST' && c.url.endsWith('/webhook_endpoints'))).toBe(true);
});


test.each(["pending", "paid", "void", "refund_due"])("a %s Stripe order permanently locks the account",async status=>{
 await save();
 transaction(tx => reserveGuestPermit(tx, {plate:"LOCK1",make:"Ford",email:"lock@example.com",mode:"hourly",quantity:60,unitRateCents:300,amountCents:300,startsAt:tx.now,endsAt:new Date(Date.parse(tx.now)+3600000).toISOString(),holdUntil:new Date(Date.parse(tx.now)+2160000).toISOString(),termsVersion:TERMS_VERSION}));
 await query("UPDATE main.orders SET status=$1,stripe_session_closed_at=at(0) WHERE property_id=1",[status]);
 accountId="acct_new";
 await expect(saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001")).rejects.toMatchObject({code:"invalid_input",message:"This property already takes payments through another Stripe account. Contact support to switch."});
 await expect(query("UPDATE main.stripe_accounts SET stripe_account_id=NULL WHERE property_id=1")).rejects.toThrow("stripe_account_locked");
});

test("accounts may change before the first Stripe order",async()=>{
 await save(); accountId="acct_new";
 expect(await saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001")).toMatchObject({stripeAccountId:"acct_new"});
});

test("two readiness fetches resolving in reverse order keep the newer result",async()=>{
 await save();
 const original=globalThis.fetch;
 let started!:()=>void;
 const waiting=new Promise<void>(resolve=>{started=resolve;});
 let release!:(response:Response)=>void;
 const pending=new Promise<Response>(resolve=>{release=resolve;});
 let first=true;
 vi.stubGlobal("fetch",vi.fn<typeof fetch>(async(url,init)=>{
  if(String(url).endsWith("/account") && first){first=false;started();return pending;}
  return original(url,init);
 }));
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-25200) WHERE property_id=1");
 const older=runStripeAccountJob(Infinity);
 await waiting;
 await new Promise(resolve=>setTimeout(resolve,10));
 await runStripeAccountJob(Infinity);
 release(Response.json({id:accountId,charges_enabled:false,requirements:{disabled_reason:"requirements.past_due"}}));
 await older;
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
 expect(reportIncident).not.toHaveBeenCalled();
});

test("a failed readiness check waits five minutes before retrying",async()=>{
 enabled=false; await save();
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-360) WHERE property_id=1");
 const original=globalThis.fetch;
 vi.stubGlobal("fetch",vi.fn<typeof fetch>(async(url,init)=>{
  if(String(url).endsWith("/account")) return Response.json({error:{type:"api_error",message:"Unavailable"}},{status:503});
  return original(url,init);
 }));
 await expect(runStripeAccountJob(Infinity)).rejects.toThrow();
 vi.stubEnv("NEXT_PUBLIC_SITE_URL","https://changed.example");
 calls=[];
 await runStripeAccountJob(Infinity);
 expect(calls).toEqual([]);
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-301) WHERE property_id=1");
 await expect(runStripeAccountJob(Infinity)).rejects.toThrow();
});


test("first guest checkout uses the account kept when its order commits",async()=>{
 await save();
 const before=Promise.withResolvers<void>(), reserveNow=Promise.withResolvers<void>();
 const committed=Promise.withResolvers<void>(), openNow=Promise.withResolvers<void>();
 const realAccount = stripeAccounts.getStripeAccount;
 let reads = 0;
 const spy = vi.spyOn(stripeAccounts, "getStripeAccount").mockImplementation(async () => {
  if (++reads === 1) { before.resolve(); await reserveNow.promise; }
  const account = await realAccount();
  if (reads === 2) { committed.resolve(); await openNow.promise; }
  return account;
 });
 const checkout=startCheckout({plate:"RACE1",make:"Ford",email:"race@example.com",mode:"hourly",quantity:60}, TERMS_VERSION);
 try {
  await Promise.race([before.promise,checkout]);
  accountId="acct_new";
  await saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001");
  reserveNow.resolve();
  await Promise.race([committed.promise,checkout]);
  expect(await query("SELECT id FROM orders")).toHaveLength(1);
  accountId="acct_convergence";
  await expect(save()).rejects.toMatchObject({code:"invalid_input"});
  expect(await getStripeAccount()).toMatchObject({stripeAccountId:"acct_new"});
  openNow.resolve();
  await expect(checkout).resolves.toMatchObject({url:"https://checkout.example/session"});
  expect(calls.find(c=>c.url.endsWith("/checkout/sessions"))?.authorization).toBe("Bearer sk_test_new");
 } finally {reserveNow.resolve();openNow.resolve();await checkout.catch(()=>{});spy.mockRestore();}
});

test("same-account key rotation keeps payments open with readiness and account events in flight",async()=>{
 await saveStripeAccount({secretKey:"sk_test_rotation_original"},"00000000-0000-0000-0000-000000000001");
 const webhook=()=>query("SELECT webhook_endpoint_id,webhook_secret_ciphertext,webhook_url FROM stripe_accounts");
 const endpoint=await webhook();
 await query("UPDATE main.stripe_accounts SET readiness_checked_at=at(-25200) WHERE property_id=1");
 const original=globalThis.fetch;
 const jobStarted=Promise.withResolvers<void>(), jobResponse=Promise.withResolvers<Response>();
 const eventStarted=Promise.withResolvers<void>(), eventResponse=Promise.withResolvers<Response>();
 const registering=Promise.withResolvers<void>(), finishRegistration=Promise.withResolvers<void>();
 let rotatedReads=0;
 vi.stubGlobal("fetch",vi.fn<typeof fetch>(async(url,init)=>{
  const key=new Headers(init?.headers).get("authorization");
  if(String(url).endsWith("/account") && key==="Bearer sk_test_rotation_original"){
   jobStarted.resolve();return jobResponse.promise;
  }
  if(String(url).endsWith("/account") && key==="Bearer sk_test_rotated" && ++rotatedReads===2){
   eventStarted.resolve();return eventResponse.promise;
  }
  if(String(url).includes("/webhook_endpoints") && key==="Bearer sk_test_rotated"){
   registering.resolve(); await finishRegistration.promise;
  }
  return original(url,init);
 }));
 const job=runStripeAccountJob(Infinity);
 await Promise.race([jobStarted.promise,job]);
 const rotation=saveStripeAccount({secretKey:"sk_test_rotated"},"00000000-0000-0000-0000-000000000001");
 let update: Promise<Response> | undefined;
 try {
  await Promise.race([registering.promise,rotation]);
  update=event("account.updated",{id:accountId});
  await Promise.race([eventStarted.promise,update]);
  expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
  expect(await webhook()).toEqual(endpoint);
  await expect(startCheckout({plate:"ROTATE1",make:"Ford",email:"rotate@example.com",mode:"hourly",quantity:60}, TERMS_VERSION)).resolves.toMatchObject({url:"https://checkout.example/session"});
  const restricted=()=>Response.json({id:accountId,charges_enabled:false,requirements:{disabled_reason:"requirements.past_due"}});
  // The background check started before the save's own Stripe check: its late answer lands while the save is still running.
  jobResponse.resolve(restricted());
  await job;
  expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
  finishRegistration.resolve();
  await expect(rotation).resolves.toMatchObject({chargesEnabled:true});
  eventResponse.resolve(restricted()); expect((await update).status).toBe(200);
  expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
  expect(await webhook()).toEqual(endpoint);
  expect(creates).toBe(1);
  expect(calls.some(c=>c.method==="DELETE")).toBe(false);
  expect(reportIncident).not.toHaveBeenCalled();
 } finally {
  finishRegistration.resolve();
  jobResponse.resolve(Response.json({id:accountId,charges_enabled:true}));
  eventResponse.resolve(Response.json({id:accountId,charges_enabled:true}));
  await Promise.allSettled([job,update,rotation]);
 }
});

test("moving the same Stripe account from a test key to a live key replaces its webhook",async()=>{
 // Live keys are never sent to a test server address; fetch is already faked for every request here.
 vi.stubEnv("STRIPE_API_BASE","");
 await saveStripeAccount({secretKey:"sk_test_golive"},"00000000-0000-0000-0000-000000000001");
 expect(creates).toBe(1);
 await saveStripeAccount({secretKey:"sk_live_golive"},"00000000-0000-0000-0000-000000000001");
 // Test and live mode keep separate webhooks: the live key registers its own and the test-mode one is deleted with the test key.
 expect(creates).toBe(2);
 expect(calls.find(c=>c.method==="DELETE")?.authorization).toBe("Bearer sk_test_golive");
 expect(await getStripeAccount()).toMatchObject({livemode:true});
});
