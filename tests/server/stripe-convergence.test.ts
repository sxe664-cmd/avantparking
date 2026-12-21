import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import Stripe from "stripe";
import { startDatabase } from "../db/harness";
import { query, useTestProperty } from "../../lib/db";
import { saveStripeAccount, runStripeAccountJob, getStripeAccount, ensureStripeWebhookEndpoint } from "../../lib/server/stripe-account";
import { receiveWebhook } from "../../app/api/stripe/webhook/handler";
import { reportIncident } from "../../lib/server/incidents";
vi.mock("../../lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("../../lib/server/checkout", () => ({ settleCheckoutSession: vi.fn() }));
let db: Awaited<ReturnType<typeof startDatabase>>;
let calls: {url: string; method: string; body: URLSearchParams; key: string | null}[];
let enabled = true;
let accountId = "acct_convergence";
let endpointDisabled = false;
let replayDeleted = false;
let creates = 0;
let webhookFails = false;
vi.mock("../../lib/server/mail-account", () => ({ getMailAccount: vi.fn().mockResolvedValue(null), sendAccountEmail: vi.fn().mockResolvedValue(undefined) }));
import { getMailAccount, sendAccountEmail } from "../../lib/server/mail-account";
beforeAll(async () => {
 db = await startDatabase();
 vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
 vi.stubEnv("MAIL_SECRET_KEY", "stripe convergence isolated test secret");
 vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
 useTestProperty(1);
});
afterAll(async () => { await db.stop(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
beforeEach(async () => {
 await db.ownerPool.query("DELETE FROM notifications; DELETE FROM refunds; DELETE FROM orders; DELETE FROM permits; DELETE FROM stripe_accounts");
 webhookFails=false; vi.mocked(getMailAccount).mockResolvedValue(null); vi.mocked(sendAccountEmail).mockClear();
 calls=[]; enabled=true; accountId="acct_convergence"; endpointDisabled=false; replayDeleted=false; creates=0; vi.mocked(reportIncident).mockClear();
 vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
 vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
  const request={url:String(url),method:init?.method ?? "GET",body:new URLSearchParams(String(init?.body ?? "")),key:new Headers(init?.headers).get("idempotency-key")}; calls.push(request);
  if (request.url.endsWith("/account")) return Response.json({id:accountId,charges_enabled:enabled,requirements:{disabled_reason:enabled ? null : "requirements.past_due"}});
  if (request.method === "POST" && request.url.endsWith("/webhook_endpoints")) {
   if (webhookFails) return Response.json({error:{type:"api_error",message:"Unavailable"}},{status:503});
   creates++; return Response.json({id:replayDeleted && creates===1 ? "we_deleted" : "we_current",secret:"whsec_convergence"});
  }
  if (request.url.endsWith("/we_deleted")) return Response.json({error:{type:"invalid_request_error",code:"resource_missing",message:"No endpoint"}},{status:404});
  return Response.json({id:"we_current",status:endpointDisabled ? "disabled" : "enabled",url:"https://parking.example/api/stripe/webhook/sense28",enabled_events:["account.updated"]});
 }));
});
const save=()=>saveStripeAccount({secretKey:"sk_test_convergence"},"00000000-0000-0000-0000-000000000001");
const event=(type:string, object:unknown)=>{
 const payload=JSON.stringify({id:"evt_convergence",type,data:{object}});
 return receiveWebhook(new Request("https://parking.example/hook",{method:"POST",body:payload,headers:{"stripe-signature":new Stripe("sk_test_signer").webhooks.generateTestHeaderString({payload,secret:"whsec_test"})}}),"whsec_test");
};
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
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '7 hours'");
 enabled=true; await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
});
test("a deleted idempotent create is replaced before persistence",async()=>{
 replayDeleted=true; await save();
 expect(creates).toBe(2);
 expect(calls.filter(c=>c.method==="POST" && c.url.endsWith("/webhook_endpoints"))[1].key).not.toBe(calls.find(c=>c.method==="POST" && c.url.endsWith("/webhook_endpoints"))!.key);
 expect((await query<{webhookEndpointId:string}>("SELECT webhook_endpoint_id FROM stripe_accounts"))[0].webhookEndpointId).toBe("we_current");
 await ensureStripeWebhookEndpoint();
});


test("webhook failure pauses payments until the minute job repairs the connection",async()=>{
 webhookFails=true;
 expect(await save()).toMatchObject({chargesEnabled:false,detailsReason:"Webhook not registered yet"});
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:false,detailsReason:"Webhook not registered yet"});
 webhookFails=false;
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '5 minutes 1 second'");
 await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true,detailsReason:null});
});

test("changed keys notify every property staff member and email failure cannot block saving",async()=>{
 await db.ownerPool.query("INSERT INTO staff(user_id,email,name,property_id) VALUES ('00000000-0000-0000-0000-000000000001','changer@example.com','Key Changer',1),('00000000-0000-0000-0000-000000000002','other@example.com','Other',1),('00000000-0000-0000-0000-000000000003','foreign@example.com','Foreign',101) ON CONFLICT(user_id) DO UPDATE SET property_id=excluded.property_id,email=excluded.email,name=excluded.name");
 vi.mocked(getMailAccount).mockResolvedValue({login:"mail",address:"sender@example.com",senderName:"Hotel",hasPassword:true});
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
 await db.ownerPool.query("INSERT INTO stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id) VALUES(101,'unused',false,'acct_foreign')");
 accountId="acct_foreign";
 await expect(save()).rejects.toMatchObject({code:"invalid_input",message:"This Stripe account is already connected to Other 101. Each property needs its own Stripe account."});
 expect(await getStripeAccount()).toBeNull();
 expect(reportIncident).not.toHaveBeenCalled();
 await expect(db.ownerPool.query("INSERT INTO stripe_accounts(property_id,secret_key_ciphertext,livemode,stripe_account_id) VALUES(1,'unused',false,'acct_foreign')")).rejects.toMatchObject({code:"23505"});
});

test("any Stripe order permanently blocks an account switch but permits key rotation",async()=>{
 await save();
 await query("SELECT * FROM reserve_permit('101','SWITCH1','Ford','Blue','switch@example.com','hourly',1,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes')");
 accountId="acct_new";
 await expect(saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001")).rejects.toMatchObject({code:"invalid_input",message:"This property already takes payments through another Stripe account. Contact support to switch."});
 expect(await getStripeAccount()).toMatchObject({stripeAccountId:"acct_convergence"});
 accountId="acct_convergence";
 await expect(saveStripeAccount({secretKey:"sk_test_rotated"},"00000000-0000-0000-0000-000000000001")).resolves.toMatchObject({chargesEnabled:true});
 await query("UPDATE orders SET status='void',stripe_session_closed_at=now() WHERE status='pending'");
});

test("a paused lot rechecks readiness and repairs a disabled endpoint after five minutes",async()=>{
 enabled=false; await save();
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '5 minutes 1 second'");
 enabled=true; endpointDisabled=true; calls=[];
 await runStripeAccountJob(Infinity);
 expect(await getStripeAccount()).toMatchObject({chargesEnabled:true});
 expect(calls.some(c=>c.method==='POST' && c.url.endsWith('/webhook_endpoints'))).toBe(true);
});


test.each(["pending", "paid", "void", "refund_due"])("a %s Stripe order permanently locks the account",async status=>{
 await save();
 await query("SELECT * FROM reserve_permit('101','LOCK1','Ford','Blue','lock@example.com','hourly',1,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes')");
 await query("UPDATE orders SET status=$1,stripe_session_closed_at=now()",[status]);
 accountId="acct_new";
 await expect(saveStripeAccount({secretKey:"sk_test_new"},"00000000-0000-0000-0000-000000000001")).rejects.toMatchObject({code:"invalid_input",message:"This property already takes payments through another Stripe account. Contact support to switch."});
 await expect(query("UPDATE stripe_accounts SET stripe_account_id=NULL")).rejects.toThrow("stripe_account_locked");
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
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '7 hours'");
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
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '6 minutes'");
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
 await query("UPDATE stripe_accounts SET readiness_checked_at=now()-interval '5 minutes 1 second'");
 await expect(runStripeAccountJob(Infinity)).rejects.toThrow();
});


test("the account switch waits for checkout's settings lock and sees its first order",async()=>{
 await save();
 const checkout=await db.pool.connect();
 try {
  await checkout.query("BEGIN");
  await checkout.query("SELECT 1 FROM settings FOR UPDATE");
  let finished=false;
  const switchAccount=query("UPDATE stripe_accounts SET stripe_account_id='acct_new'")
   .then(()=>{finished=true;return null;},error=>{finished=true;return error;});
  await new Promise(resolve=>setTimeout(resolve,25));
  expect(finished).toBe(false);
  await checkout.query("SELECT * FROM reserve_permit('101','RACE1','Ford','Blue','race@example.com','hourly',1,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes')");
  await checkout.query("COMMIT");
  expect(await switchAccount).toMatchObject({message:"stripe_account_locked"});
  expect(await getStripeAccount()).toMatchObject({stripeAccountId:"acct_convergence"});
 } finally {await checkout.query("ROLLBACK");checkout.release();}
});
