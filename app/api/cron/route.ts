import { timingSafeEqual } from "node:crypto";
import { runNotificationJob } from "@/lib/server/notifications";

export const runtime = "nodejs";
export async function POST(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await runNotificationJob();
    return Response.json({ ok: true });
  } catch {
    return Response.json({ error: "Notification job failed" }, { status: 500 });
  }
}
