import { runStripeAccountJob } from "@/lib/server/stripe-account";
import { recordCronFinish, reportIncident } from "@/lib/server/incidents";
import { runCheckoutJob } from "@/lib/server/checkout";
import { timingSafeEqual } from "node:crypto";
import { withProperty } from "@/lib/db";
import { runNotificationJob } from "@/lib/server/notifications";
import { listPropertyIds } from "@/lib/server/property-scope";
import { runRefundJob } from "@/lib/server/refunds";
import { runRecentRefundJob } from "@/lib/server/refund-reconciliation";

export const runtime = "nodejs";
export const maxDuration = 60;
const PROPERTIES_AT_ONCE = 3;
export async function POST(request: Request): Promise<Response> {
  const deadline = performance.now() + maxDuration * 1_000 - 2_000;
  const secret = process.env.CRON_SECRET;
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const jobs = ["checkout", "refund", "notification", "recent_refund", "stripe_account"] as const;
    let failures = 0;
    let propertyIds: number[];
    try { propertyIds = await listPropertyIds(); } catch (error) {
      reportIncident({ kind: "scheduled_job_failed", error });
      return Response.json({ error: "Parking cron failed" }, { status: 500 });
    }
    // A few properties at a time share the deadline, so one slow property cannot hold up the rest.
    const queue = [...propertyIds];
    const runNext = async (): Promise<void> => {
      for (let propertyId = queue.shift(); propertyId !== undefined; propertyId = queue.shift()) {
        const id = propertyId;
        await withProperty(id, async () => {
          const results = await Promise.allSettled([runCheckoutJob(deadline), runRefundJob(deadline), runNotificationJob(deadline), runRecentRefundJob(deadline), runStripeAccountJob(deadline)]);
          results.forEach((result, index) => {
            if (result.status === "rejected") {
              failures++;
              reportIncident({ kind: "scheduled_job_failed", job: jobs[index], error: result.reason });
            }
          });
        });
      }
    };
    await Promise.all(Array.from({ length: PROPERTIES_AT_ONCE }, runNext));
    return failures ? Response.json({ error: "Parking cron failed" }, { status: 500 }) : Response.json({ ok: true });
  } finally {
    await recordCronFinish();
  }
}
