import { getPermitByToken } from "@/lib/server/checkout";
import { withPermitToken } from "@/lib/server/property-scope";
import { getSettings } from "@/lib/server/settings";
import { settingsSchema } from "@/lib/validation";
import { guestPermitStatus } from "../permit-status";
import { settleReturn } from "../settle-return";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return withPermitToken(token, async (token) => {
    let permit = await getPermitByToken(token);
    if (permit && await settleReturn(permit, new URL(request.url).searchParams.get("session_id")) === "settled") {
      permit = await getPermitByToken(token);
    }
    if (!permit) return new Response(null, { status: 404, headers });
    const settings = settingsSchema.safeParse(await getSettings());
    if (!settings.success) return new Response(null, { status: 503, headers });
    const { version } = guestPermitStatus(permit, Date.now(), settings.data.reminderMinutes);
    return Response.json({ version }, { headers });
  });
}
