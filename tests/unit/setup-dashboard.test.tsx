import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { setupHasPermits } from "@/app/staff/setup/actions";
import { StaffDashboardView } from "@/components/staff/dashboard-view";
import type { Settings } from "@/lib/types";
vi.mock("@/app/staff/setup/actions", () => ({ setupPaymentsReady: vi.fn(), setupHasPermits: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/use-json-polling", () => ({ useJsonPolling: () => ({ data: null, stale: false }) }));
vi.mock("@/components/staff/new-permit", () => ({ NewPermit: () => null }));
const render = async (paymentsReady: boolean, mailHealthy = true, q = "") => renderToStaticMarkup(await StaffDashboardView({
    paymentsReady, settings: { timezone: "UTC" } as Settings,
    view: { q, status: q ? "all" : "now", explicitStatus: undefined, paymentsTab: false },
    initial: { now: 1000, mailHealthy, permits: [], payments: [], dashboard: { activeCount: 0, capacity: 10, available: 10, held: 0, expiringSoon: 0, revenueTodayCents: 0 } },
  }));
it("shows a payment setup link only while the property cannot charge", async () => {
  expect(await render(false)).toContain("Payments are not set up yet");
  expect(await render(false)).toContain('href="/staff/settings#payments-heading"');
  expect(await render(false)).toContain("Finish setup");
  expect(await render(true)).not.toContain("Payments are not set up yet");
});

it("offers a button to connect Brevo while guest emails are off", async () => {
  const html = await render(true, false);
  expect(html).toMatch(/<a(?=[^>]*data-variant="default")(?=[^>]*href="\/staff\/settings#email-heading")[^>]*>Connect Brevo<\/a>/);
  expect(await render(true, true)).not.toContain("Connect Brevo");
});

it("distinguishes a brand-new property from searches hiding existing permits", async () => {
  vi.mocked(setupHasPermits).mockResolvedValueOnce(false);
  const fresh = await render(true);
  expect(fresh).toContain("No cars parked yet. New permits appear here when guests pay.");
  expect(fresh).not.toContain("No permits match these filters.");
  vi.mocked(setupHasPermits).mockResolvedValueOnce(true);
  const filtered = await render(true, true, "ABC");
  expect(filtered).toContain("No permits match these filters.");
  expect(filtered).not.toContain("No cars parked yet.");
});
