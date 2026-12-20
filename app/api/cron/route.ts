import { reportIncident } from "@/lib/server/incidents";
import { runCheckoutJob } from "@/lib/server/checkout";
import { timingSafeEqual } from "node:crypto";
import { runNotificationJob } from "@/lib/server/notifications";
import { runRefundJob } from "@/lib/server/refunds";
import { runRecentRefundJob } from "@/lib/server/refund-reconciliation";

export const runtime = "nodejs";
export const maxDuration = 60;
export async function POST(request: Request): Promise<Response> {
  const deadline = performance.now() + maxDuration * 1_000 - 2_000;
  const secret = process.env.CRON_SECRET;
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const jobs = ["checkout", "refund", "notification", "recent_refund"] as const;
  const results = await Promise.allSettled([runCheckoutJob(deadline), runRefundJob(deadline), runNotificationJob(deadline), runRecentRefundJob(deadline)]);
  const failed = results.flatMap((result, index) => result.status === "rejected" ? [{ job: jobs[index], error: result.reason }] : []);
  if (failed.length) {
    for (const { job, error } of failed) reportIncident({ kind: "scheduled_job_failed", job, error });
    return Response.json({ error: "Parking cron failed" }, { status: 500 });
  }
  return Response.json({ ok: true });
}
