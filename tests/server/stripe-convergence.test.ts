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
let replayDeleted = false;
let creates = 0;
beforeAll(async () => {
 db = await startDatabase();
 vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
 vi.stubEnv("MAIL_SECRET_KEY", "stripe convergence isolated test secret");
 vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
 useTestProperty(1);
});
afterAll(async () => { await db.stop(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
beforeEach(async () => {
 await db.ownerPool.query("DELETE FROM stripe_accounts");
 calls=[]; enabled=true; replayDeleted=false; creates=0; vi.mocked(reportIncident).mockClear();
 vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://parking.example");
 vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
  const request={url:String(url),method:init?.method ?? "GET",body:new URLSearchParams(String(init?.body ?? "")),key:new Headers(init?.headers).get("idempotency-key")}; calls.push(request);
  if (request.url.endsWith("/account")) return Response.json({id:"acct_convergence",charges_enabled:enabled,requirements:{disabled_reason:enabled ? null : "requirements.past_due"}});
  if (request.method === "POST" && request.url.endsWith("/webhook_endpoints")) {
   creates++; return Response.json({id:replayDeleted && creates===1 ? "we_deleted" : "we_current",secret:"whsec_convergence"});
  }
  if (request.url.endsWith("/we_deleted")) return Response.json({error:{type:"invalid_request_error",code:"resource_missing",message:"No endpoint"}},{status:404});
  return Response.json({id:"we_current",url:"https://parking.example/api/stripe/webhook/sense28",enabled_events:["account.updated"]});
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
