import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { StaffDashboardView } from "@/components/staff/dashboard-view";
import type { Settings } from "@/lib/types";
vi.mock("@/app/staff/setup/actions", () => ({ setupPaymentsReady: vi.fn() }));
vi.mock("@/lib/use-json-polling", () => ({ useJsonPolling: () => ({ data: null, stale: false }) }));
vi.mock("@/components/staff/new-permit", () => ({ NewPermit: () => null }));
vi.mock("@/components/staff/permits-table", () => ({ PermitsTable: () => null }));
it("shows a payment setup link only while the property cannot charge", () => {
  const render = (paymentsReady: boolean) => renderToStaticMarkup(createElement(StaffDashboardView, {
    paymentsReady, settings: { timezone: "UTC" } as Settings,
    view: { q: "", status: "now", explicitStatus: undefined, paymentsTab: false },
    initial: { now: 1000, mailHealthy: true, permits: [], payments: [], dashboard: { activeCount: 0, capacity: 10, available: 10, held: 0, expiringSoon: 0, revenueTodayCents: 0 } },
  }));
  expect(render(false)).toContain("Payments are not set up yet");
  expect(render(false)).toContain('href="/staff/settings#payments-heading"');
  expect(render(false)).toContain("Finish setup");
  expect(render(true)).not.toContain("Payments are not set up yet");
});
