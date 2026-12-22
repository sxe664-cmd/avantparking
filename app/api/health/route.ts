import { checkCronHeartbeat } from "@/lib/server/incidents";

export const dynamic = 'force-dynamic';

export function GET() {
  checkCronHeartbeat();
  return Response.json({ ok: true, release: process.env.APP_RELEASE ?? null }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
