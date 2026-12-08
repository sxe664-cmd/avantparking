import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { DashboardFilters } from "../../components/staff/dashboard-filters";
import { expect, test } from "vitest";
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
  { status: "now" as const, q: "", explicit: false, named: false, clear: false },
  { status: "all" as const, q: "UNPAID", explicit: false, named: false, clear: true },
  { status: "now" as const, q: "UNPAID", explicit: true, named: false, clear: true },
  { status: "all" as const, q: "", explicit: true, named: true, clear: true },
])("search status $status, explicit $explicit preserves the default-search contract", async ({ named, clear, ...props }) => {
  const html = await new Response(await renderToReadableStream(createElement(DashboardFilters, props))).text();
  expect(html.includes('name="status"')).toBe(named);
  expect(html.includes('>Clear<')).toBe(clear);
  expect(html).toContain(`<option value="${props.status}" selected="">`);
  expect(html).toContain("Parked now");
  expect(html).toContain("All statuses");
});
