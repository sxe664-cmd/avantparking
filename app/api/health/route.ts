export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ ok: true, release: process.env.APP_RELEASE ?? null }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
