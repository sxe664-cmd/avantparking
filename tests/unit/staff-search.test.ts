vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/server/stripe-account", () => ({ getStripeAccount: async () => null }));
import { expect, test, vi } from "vitest";
import StaffDashboard from "@/app/staff/(app)/page";
import { GET } from "@/app/staff/dashboard-data/route";
const { listPermits, listPayments, requireStaff, getMailAccountHealth, poll } = vi.hoisted(() => ({
  getMailAccountHealth: vi.fn(async () => false),
  poll: { data: undefined as unknown },
  listPermits: vi.fn().mockResolvedValue([]),
  listPayments: vi.fn().mockResolvedValue([]),
  requireStaff: vi.fn().mockResolvedValue({ userId: "staff", email: "staff@example.test", propertyId: 1 }),
}));
vi.mock("@/lib/server/mail-account", () => ({ getMailAccountHealth }));
vi.mock("@/lib/use-json-polling", () => ({ useJsonPolling: (_url: string, _interval: number, parse: (data: unknown) => unknown) => ({ data: poll.data && parse(poll.data), stale: false }) }));
vi.mock("@/lib/server/auth", () => ({ requireStaff, withStaff: async (fn: (staff: unknown) => Promise<unknown>) => fn(await requireStaff()) }));
vi.mock("@/lib/db", () => ({ withProperty: (_id: number, fn: () => Promise<unknown>) => fn(), query: async () => [{ hasPermits: false }] }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ timezone: "UTC" }) }));
vi.mock("@/lib/server/staff", () => ({
  listPermits, getDashboard: async () => ({ capacity: 1, activeCount: 0, held: 0, available: 1, expiringSoon: 0, revenueTodayCents: 0 }),
  listPayments, getPermitDetail: vi.fn(),
}));
vi.mock("@/components/staff/new-permit", () => ({ NewPermit: () => null }));
vi.mock("@/components/staff/permit-detail", () => ({ PermitDetailSheet: () => null }));
test.each([
  [{ q: "ABC", status: "now" }, "all"],
  [{ q: "ABC" }, "all"],
  [{ status: "now" }, "now"],
  [{ q: "ABC", status: "expired" }, "expired"],
] as const)("dashboard search %j uses %s", async (params, status) => {
  await StaffDashboard({ searchParams: Promise.resolve(params) });
  expect(listPermits).toHaveBeenLastCalledWith({ q: "q" in params ? params.q : "", status });
});

test("dashboard JSON uses the same search and filter, and never caches staff data", async () => {
  const response = await GET(new Request("https://parking.test/staff/dashboard-data?q=ABC&status=expired"));
  expect(listPermits).toHaveBeenLastCalledWith({ q: "ABC", status: "expired" });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({
    now: expect.any(Number), dashboard: { capacity: 1, available: 1 }, permits: [], payments: [],
  });
  listPermits.mockClear();
  const payments = await GET(new Request("https://parking.test/staff/dashboard-data?tab=payments"));
  expect(payments.ok).toBe(true);
  expect(listPayments).toHaveBeenCalledOnce();
  expect(listPermits).not.toHaveBeenCalled();
});

test("dashboard JSON requires staff before reading permit rows", async () => {
  requireStaff.mockRejectedValueOnce(new Error("signed out"));
  listPermits.mockClear();
  await expect(GET(new Request("https://parking.test/staff/dashboard-data"))).rejects.toThrow("signed out");
  expect(listPermits).not.toHaveBeenCalled();
});


test("dashboard links missing Brevo to email settings", async () => {
  const { renderToReadableStream } = await import("react-dom/server");
  const page = await StaffDashboard({ searchParams: Promise.resolve({}) });
  const html = await new Response(await renderToReadableStream(page)).text();
  expect(html).toContain("Guest emails are off.");
  expect(html).toContain('/staff/settings#email-heading');
});

test("an open dashboard shows and clears the email warning from polling responses", async () => {
  const { renderToReadableStream } = await import("react-dom/server");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  const warning = "Guest emails are off.";
  try {
    getMailAccountHealth.mockResolvedValue(true);
    const page = await StaffDashboard({ searchParams: Promise.resolve({}) });
    expect(await new Response(await renderToReadableStream(page)).text()).not.toContain(warning);
    getMailAccountHealth.mockResolvedValue(false);
    clock.mockReturnValue(2000);
    poll.data = await (await GET(new Request("https://parking.test/staff/dashboard-data"))).json();
    expect(await new Response(await renderToReadableStream(page)).text()).toContain(warning);
    getMailAccountHealth.mockResolvedValue(true);
    clock.mockReturnValue(3000);
    poll.data = await (await GET(new Request("https://parking.test/staff/dashboard-data"))).json();
    expect(await new Response(await renderToReadableStream(page)).text()).not.toContain(warning);
  } finally {
    clock.mockRestore();
    poll.data = undefined;
    getMailAccountHealth.mockResolvedValue(false);
  }
});
