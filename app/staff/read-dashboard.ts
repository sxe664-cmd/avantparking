import "server-only";
import { getDashboard, listPayments, listPermits } from "@/lib/server/staff";
import { getMailAccountHealth } from "@/lib/server/mail-account";
import type { DashboardData, DashboardView } from "./dashboard-data";

export async function readDashboard({ q, status, paymentsTab }: DashboardView): Promise<DashboardData> {
  // Timestamp before the reads so an in-flight poll cannot overwrite a newer action render.
  const now = Date.now();
  const [dashboard, permits, payments, mailHealthy] = await Promise.all([
    getDashboard(),
    paymentsTab ? [] : listPermits({ q, status }),
    paymentsTab ? listPayments() : [],
    getMailAccountHealth(),
  ]);
  return { dashboard, now, permits, payments, mailHealthy };
}
