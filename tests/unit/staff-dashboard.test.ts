import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { DashboardFilters } from "../../components/staff/dashboard-filters";
import { expect, test, vi } from "vitest";
import { dashboardView } from "../../app/staff/dashboard-data";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
import { permitTimeLeft } from "../../components/staff/permit-time";
import { countdownStage } from "../../lib/countdown";


test("time left uses minutes, overstay wording and no countdown for unpaid or cancelled permits", () => {
  expect(permitTimeLeft("active", 80 * 60_000, 0)).toBe("1h 20m left");
  expect(permitTimeLeft("active", 1, 0)).toBe("1m left");
  expect(permitTimeLeft("active", 0, 25 * 60_000)).toBe("Ended 25m ago");
  expect(permitTimeLeft("active", 0, 0)).toBe("Just ended");
  for (const status of ["pending", "cancelled", "void"] as const)
    expect(permitTimeLeft(status, 80 * 60_000, 0)).toBe("");
  expect(countdownStage(15 * 60_000, 0, 15)).toBe("expiring");
  expect(countdownStage(15 * 60_000 + 1, 0, 15)).toBe("active");
});

test.each([
  { url: {}, selected: "now", clear: false },
  { url: { q: "UNPAID" }, selected: "all", clear: true },
  { url: { q: "UNPAID", status: "now" }, selected: "all", clear: true },
  { url: { status: "expired" }, selected: "expired", clear: true },
])("filters for $url show $selected with no apply button", async ({ url, selected, clear }) => {
  const html = await new Response(await renderToReadableStream(createElement(DashboardFilters, { view: dashboardView(url) }))).text();
  expect(html).not.toContain("Apply filters");
  expect(html.includes(">Clear<")).toBe(clear);
  expect(html).toContain(`<option value="${selected}" selected="">`);
  expect(html).toContain("Parked now");
  expect(html).toContain("All statuses");
});
