import { expect, test, vi } from "vitest";
import StaffDashboard from "@/app/staff/(app)/page";
const { listPermits } = vi.hoisted(() => ({ listPermits: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/server/auth", () => ({ requireStaff: vi.fn() }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ timezone: "UTC" }) }));
vi.mock("@/lib/server/staff", () => ({
  listPermits, getDashboard: async () => ({ capacity: 1, activeCount: 0, held: 0 }),
  listPayments: vi.fn(), getPermitDetail: vi.fn(),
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
