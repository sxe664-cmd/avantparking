import { z } from "zod";
import type { Dashboard, PaymentRecord, PermitListItem } from "@/lib/types";

const statuses = z.enum(["now", "all", "expired", "active", "pending", "cancelled", "void"]);

// The same types the server functions return, so the two cannot drift apart.
export interface DashboardData {
  now: number;
  mailHealthy: boolean;
  dashboard: Dashboard;
  permits: PermitListItem[];
  payments: PaymentRecord[];
}

/** Anything that is not our dashboard answer counts as a failed check. */
export function parseDashboardData(value: unknown): DashboardData {
  const data = value as Partial<DashboardData> | null;
  if (typeof data?.now !== "number" || typeof data.mailHealthy !== "boolean" || !data.dashboard || !Array.isArray(data.permits) || !Array.isArray(data.payments)) {
    throw new Error("Not dashboard data");
  }
  return data as DashboardData;
}

export function dashboardView(params: { q?: unknown; status?: unknown; tab?: unknown }) {
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 254) : "";
  const parsed = statuses.safeParse(params.status).data;
  const explicitStatus = parsed === "now" ? undefined : parsed;
  const status = explicitStatus ?? (q ? "all" as const : "now" as const);
  return { q, explicitStatus, status, paymentsTab: params.tab === "payments" };
}

export type DashboardView = ReturnType<typeof dashboardView>;

export function dashboardHref(view: DashboardView, paymentsTab = view.paymentsTab, permitId?: string) {
  const params = new URLSearchParams();
  if (view.q) params.set("q", view.q);
  if (view.explicitStatus) params.set("status", view.explicitStatus);
  if (paymentsTab) params.set("tab", "payments");
  if (permitId) params.set("permit", permitId);
  return params.size ? `/staff?${params}` : "/staff";
}
