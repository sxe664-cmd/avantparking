import { expect, test, vi } from "vitest";
vi.mock("../../lib/db",()=>({withProperty:(_id:number,fn:()=>Promise<void>)=>fn()}));
vi.mock("../../lib/server/property-scope",()=>({listPropertyIds:async()=>[1]}));
vi.mock("../../lib/server/checkout",()=>({runCheckoutJob:async()=>{}}));
vi.mock("../../lib/server/refunds",()=>({runRefundJob:async()=>{}}));
vi.mock("../../lib/server/notifications",()=>({runNotificationJob:async()=>{}}));
vi.mock("../../lib/server/refund-reconciliation",()=>({runRecentRefundJob:async()=>{}}));
vi.mock("../../lib/server/stripe-account",()=>({runStripeAccountJob:async()=>{throw new Error("unavailable")}}));
vi.mock("../../lib/server/incidents",()=>({reportIncident:vi.fn(),recordCronFinish:vi.fn()}));
import { POST } from "../../app/api/cron/route";
import { reportIncident } from "../../lib/server/incidents";
test("cron labels a failed Stripe account step",async()=>{
 vi.stubEnv("CRON_SECRET","test-secret");
 try {
  const response=await POST(new Request("https://parking.example/api/cron",{method:"POST",headers:{authorization:"Bearer test-secret"}}));
  expect(response.status).toBe(500);
  expect(reportIncident).toHaveBeenCalledWith(expect.objectContaining({kind:"scheduled_job_failed",job:"stripe_account"}));
 } finally {vi.unstubAllEnvs();}
});
