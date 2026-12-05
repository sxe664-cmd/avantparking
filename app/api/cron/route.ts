import { timingSafeEqual } from "node:crypto";
import { runNotificationJob } from "@/lib/server/notifications";
import { runRefundJob } from "@/lib/server/refunds";

export const runtime = "nodejs";
export const maxDuration = 60;
export async function POST(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const results = await Promise.allSettled([runRefundJob(), runNotificationJob()]);
  const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (errors.length) {
    console.error("Parking cron failed", errors);
    return Response.json({ error: "Parking cron failed" }, { status: 500 });
  }
  return Response.json({ ok: true });
}
