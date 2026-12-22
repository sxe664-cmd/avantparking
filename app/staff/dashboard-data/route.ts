import { withStaff } from "@/lib/server/auth";
import { dashboardView } from "../dashboard-data";
import { readDashboard } from "../read-dashboard";

export async function GET(request: Request) {
  return withStaff(async () => {
    const params = new URL(request.url).searchParams;
    const data = await readDashboard(dashboardView({
      q: params.get("q"), status: params.get("status"), tab: params.get("tab"),
    }));
    return Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
  });
}
