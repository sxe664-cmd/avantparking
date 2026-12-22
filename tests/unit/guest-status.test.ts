import { expect, test, vi } from "vitest";
import { guestPermitStatus } from "@/app/(guest)/p/[token]/permit-status";
import { GET } from "@/app/(guest)/p/[token]/status/route";
import type { GuestPermit } from "@/lib/types";

const now = Date.parse("2026-12-08T10:00:00Z");
const permit: GuestPermit = {
  id: "private-id", code: "CODE", plate: "PARK1", make: null,
  email: "private@example.com", mode: "hourly", status: "active", source: "manual",
  startsAt: new Date(now).toISOString(), endsAt: new Date(now + 60 * 60_000).toISOString(),
  createdAt: new Date(now).toISOString(), createdBy: null, cancelledAt: null, cancelReason: null,
  orders: [],
};

test("guest status only changes its version when the displayed permit changes", () => {
  const original = guestPermitStatus(permit, now, 15);
  const sameDisplay = guestPermitStatus({ ...permit, email: "changed@example.com" }, now + 5000, 15);
  const expiring = guestPermitStatus(permit, now + 45 * 60_000, 15);
  const expired = guestPermitStatus(permit, now + 60 * 60_000, 15);
  const extended = guestPermitStatus({ ...permit, endsAt: new Date(now + 120 * 60_000).toISOString() }, now, 15);

  expect(sameDisplay.version).toBe(original.version);
  expect(expiring.state).toBe("expiring");
  expect(expired.state).toBe("expired");
  expect(new Set([original.version, expiring.version, expired.version, extended.version]).size).toBe(4);
});

const { getPermitByToken, settleCheckoutSession } = vi.hoisted(() => ({ getPermitByToken: vi.fn(), settleCheckoutSession: vi.fn() }));
vi.mock("@/lib/server/property-scope", () => ({ withPropertySlug: (_slug: string, fn: () => Promise<unknown>) => fn(), withPermitToken: (token: string, fn: (token: string) => Promise<unknown>) => fn(token), propertyBrand: async () => ({ slug: "sense28", name: "Sense28", hasLogo: false }) }));
vi.mock("@/lib/server/checkout", () => ({ getPermitByToken, settleCheckoutSession }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({
  propertyName: "Hotel", capacity: 20, hourlyRateCents: 500, nightlyRateCents: 2000,
  hourlyEnabled: true, overnightEnabled: true, hourlyDurations: [1], overnightDurations: [1],
  checkoutTime: "11:00", timezone: "America/New_York", reminderMinutes: 15,
  notifyExpiring: false, notifyExpired: false,
}) }));

test("guest JSON returns only a version for a resolved signed permit", async () => {
  getPermitByToken.mockResolvedValueOnce(null).mockResolvedValueOnce(permit);
  const request = new Request("https://parking.test/p/token/status");
  const denied = await GET(request, { params: Promise.resolve({ token: "invalid" }) });
  expect(denied.status).toBe(404);
  expect(await denied.text()).toBe("");

  const response = await GET(request, { params: Promise.resolve({ token: "signed-permit-token" }) });
  expect(getPermitByToken).toHaveBeenLastCalledWith("signed-permit-token");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ version: expect.stringMatching(/^[a-f0-9]{64}$/) });
});

test("a status check confirms the guest's own unconfirmed checkout and no other", async () => {
  const order = { id: "order", status: "pending", stripeSessionId: "cs_mine", holdExpiresAt: null, refundedCents: 0, amountCents: 300 };
  getPermitByToken.mockResolvedValue({ ...permit, orders: [order] });
  const check = (session: string) => GET(new Request(`https://parking.test/p/token/status?session_id=${session}`), { params: Promise.resolve({ token: "mine" }) });

  expect((await check("cs_someone_else")).status).toBe(200);
  expect(settleCheckoutSession).not.toHaveBeenCalled();
  expect((await check("cs_mine")).status).toBe(200);
  expect(settleCheckoutSession).toHaveBeenCalledExactlyOnceWith("cs_mine");
});
