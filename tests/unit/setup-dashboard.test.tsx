import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { setupHasPermits } from "@/app/staff/setup/actions";
import { StaffDashboardView } from "@/components/staff/dashboard-view";
import type { Settings } from "@/lib/types";
import type { ReactElement, ReactNode } from "react";
import { StaffDashboardContent } from "@/components/staff/dashboard-content";
const hooks = vi.hoisted(() => ({ active: false, cursor: 0, states: [] as unknown[], dependencies: [] as (readonly unknown[] | undefined)[], effects: [] as (() => unknown)[], data: null as unknown }));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return { ...react,
    useState: (initial: unknown) => {
      if (!hooks.active) return react.useState(initial);
      const index = hooks.cursor++;
      if (!(index in hooks.states)) hooks.states[index] = initial;
      return [hooks.states[index], (value: unknown) => { hooks.states[index] = value; }];
    },
    useEffect: (effect: () => unknown, dependencies?: readonly unknown[]) => {
      if (!hooks.active) return react.useEffect(effect as () => void, dependencies);
      const index = hooks.cursor++;
      if (!dependencies || !hooks.dependencies[index] || dependencies.some((value, i) => value !== hooks.dependencies[index]?.[i])) hooks.effects.push(effect);
      hooks.dependencies[index] = dependencies;
    },
  };
});
vi.mock("@/app/staff/setup/actions", () => ({ setupPaymentsReady: vi.fn(), setupHasPermits: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/use-json-polling", () => ({ useJsonPolling: () => ({ data: hooks.data, stale: false }) }));
vi.mock("@/components/staff/new-permit", () => ({ NewPermit: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const render = async (paymentsReady: boolean, q = "") => renderToStaticMarkup(await StaffDashboardView({
    paymentsReady, settings: { timezone: "UTC" } as Settings,
    view: { q, status: q ? "all" : "now", explicitStatus: undefined, paymentsTab: false },
    initial: { now: 1000, permits: [], payments: [], dashboard: { activeCount: 0, capacity: 10, available: 10, held: 0, revenueTodayCents: 0, revenueWeekCents: 0, revenueThirtyDaysCents: 0, revenueMonthCents: 0 } },
  }));
it("shows a payment setup link only while the property cannot charge", async () => {
  expect(await render(false)).toContain("Payments are not set up yet");
  expect(await render(false)).toContain('href="/staff/settings#payments-heading"');
  expect(await render(false)).toContain("Finish setup");
  expect(await render(true)).not.toContain("Payments are not set up yet");
});

it("does not ask staff to configure the shared email account", async () => {
  const html = await render(true);
  expect(html).not.toContain("Connect Brevo");
  expect(html).not.toContain("/staff/settings#email-heading");
});

it("distinguishes a brand-new property from searches hiding existing permits", async () => {
  vi.mocked(setupHasPermits).mockResolvedValueOnce(false);
  const fresh = await render(true);
  expect(fresh).toContain("No cars parked yet. New permits appear here when guests pay.");
  expect(fresh).not.toContain("No permits match these filters.");
  vi.mocked(setupHasPermits).mockResolvedValueOnce(true);
  const filtered = await render(true, "ABC");
  expect(filtered).toContain("No permits match these filters.");
  expect(filtered).not.toContain("No cars parked yet.");
});

it("shows each selected Collected amount and preserves the choice when fresh totals arrive", async () => {
  // Drive the component's hooks without a DOM dependency; assertions inspect the rendered card.
  hooks.states = []; hooks.dependencies = []; hooks.data = null;
  vi.mocked((await import("@/app/staff/setup/actions")).setupPaymentsReady).mockResolvedValue(true);
  const initial = { now: 1000, permits: [], payments: [], dashboard: { activeCount: 0, capacity: 10, available: 10, held: 0, revenueTodayCents: 123, revenueWeekCents: 1700, revenueThirtyDaysCents: 3900, revenueMonthCents: 2500 } };
  const props = { initial, initialHasPermits: true, settings: { timezone: "UTC" } as Settings, view: { q: "", status: "now" as const, explicitStatus: undefined, paymentsTab: false } };
  function draw() {
    hooks.active = true; hooks.cursor = 0; hooks.effects = [];
    let tree: ReactElement;
    try { tree = StaffDashboardContent(props); } finally { hooks.active = false; }
    const html = renderToStaticMarkup(tree);
    for (const effect of hooks.effects) effect();
    return { tree, html };
  }
  function picker(node: ReactNode): ReactElement<{ onChange: (event: { target: { value: string } }) => void }> | undefined {
    if (Array.isArray(node)) return node.map(picker).find(Boolean);
    if (!node || typeof node !== "object" || !("props" in node)) return;
    const element = node as ReactElement<{ children?: ReactNode; label?: ReactNode; "aria-label"?: string }>;
    if (element.props["aria-label"] === "Collected period") return element as ReturnType<typeof picker>;
    return picker(element.props.children) ?? picker(element.props.label);
  }
  try {
    let screen = draw();
    expect(screen.html).toContain("$1.23");
    for (const [period, label, amount, refreshed] of [["week", "last 7 days", "$17.00", "$18.00"], ["thirtyDays", "last 30 days", "$39.00", "$40.00"], ["month", "this month", "$25.00", "$26.00"]]) {
      hooks.data = null;
      picker(screen.tree)!.props.onChange({ target: { value: period } });
      screen = draw();
      expect(screen.html).toContain(amount);
      expect(screen.html).toContain(`value="${period}" selected="">${label}`);
      hooks.data = { ...initial, now: initial.now + 1000, dashboard: { ...initial.dashboard, revenueTodayCents: 223, revenueWeekCents: 1800, revenueThirtyDaysCents: 4000, revenueMonthCents: 2600 } };
      draw(); // Commit effects, then render any resulting state change.
      screen = draw();
      expect(screen.html).toContain(refreshed);
      expect(screen.html).toContain(`value="${period}" selected="">${label}`);
    }
  } finally { hooks.active = false; hooks.data = null; }
});
