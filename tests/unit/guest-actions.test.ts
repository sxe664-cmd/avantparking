import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/server/property-scope", () => ({ withPropertySlug: (_slug: string, fn: () => Promise<unknown>) => fn(), withPermitToken: (token: string, fn: (token: string) => Promise<unknown>) => fn(token), propertyBrand: async () => ({ slug: "sense28", name: "Sense28", hasLogo: false }) }));
vi.mock("@/lib/server/settings", () => ({ getSettings: vi.fn() }));
vi.mock("@/lib/server/checkout", () => ({
  startCheckout: vi.fn(), startExtension: vi.fn(), getPermitByToken: vi.fn(),
  releaseHold: vi.fn(), resumeCheckout: vi.fn(),
  expectedReservationErrors: { terms_changed: "The terms changed. Review them and try again." },
}));

import { TERMS_VERSION } from "../../components/guest/quote-confirmation";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getSettings } from "../../lib/server/settings";
import { getPermitByToken, startCheckout, startExtension } from "../../lib/server/checkout";
import { extendAction, registerAction } from "../../app/(guest)/actions";
import type { GuestPermit, Settings } from "../../lib/types";

const settings: Settings & {payWithinMinutes:number;lotDirections:string} = {
  payWithinMinutes:30,lotDirections:"",
  id: 1, propertyName: "Avant", capacity: 20, hourlyRateCents: 375, nightlyRateCents: 2500,
  hourlyEnabled: true, overnightEnabled: true, hourlyDurations: [1], overnightDurations: [1],
  checkoutTime: "11:00", timezone: "America/New_York", reminderMinutes: 30,
  notifyExpiring: true, notifyExpired: true,
};

function form(endsAt: string, amountCents = "2500") {
  const data = new FormData();
  for (const [key, value] of Object.entries({ plate: "AB123", make: "Toyota", email: "guest@example.com", phone: "2025550123", mode: "overnight", quantity: "1", endsAt, amountCents })) data.set(key, value);
  data.set("accepted", "true");
  data.set("termsVersion", TERMS_VERSION);
  return data;
}

describe("guest quote confirmation actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-03-14T10:00:00Z"));
    vi.mocked(getSettings).mockResolvedValue(settings);
    vi.mocked(startCheckout).mockResolvedValue({ url: "https://checkout.example/test", token: "unused" });
  });
  afterEach(() => vi.useRealTimers());

  it.each(["false", "", "on"])("refuses booking without explicit acceptance %s", async accepted => {
    const data = form("2027-03-15T15:00:00Z"); data.set("accepted", accepted);
    expect(await registerAction("sense28", { ok: true }, data)).toEqual({ ok: false, error: "Please agree to the terms before paying." });
    expect(startCheckout).not.toHaveBeenCalled();
  });
  it.each(["old", ""])("refuses a missing or stale terms version %s", async version => {
    const data = form("2027-03-15T15:00:00Z"); data.set("termsVersion", version);
    expect(await registerAction("sense28", { ok: true }, data)).toEqual({ ok: false, error: "The terms changed. Review them and try again." });
    expect(startCheckout).not.toHaveBeenCalled();
  });
  it("returns the changed overnight quote without opening payment, then accepts confirmation", async () => {
    const result = await registerAction("sense28", { ok: true }, form("2027-03-14T15:00:00Z"));
    expect(result).toMatchObject({ ok: false, updatedQuote: { endsAt: "2027-03-15T15:00:00.000Z", amountCents: 2500 } });
    expect(startCheckout).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
    await registerAction("sense28", result, form(result.updatedQuote!.endsAt));
    expect(redirect).toHaveBeenCalledWith("https://checkout.example/test");
  });

  it("requires confirmation for a changed extension expiry", async () => {
    vi.mocked(getPermitByToken).mockResolvedValue({ endsAt: "2027-03-15T15:00:00Z" } as GuestPermit);
    const result = await extendAction("token", { ok: true }, form("2027-03-15T15:00:00Z"));
    expect(result).toMatchObject({ ok: false, updatedQuote: { endsAt: "2027-03-16T15:00:00.000Z", amountCents: 2500 } });
    expect(startExtension).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("requires confirmation when the price changes even if expiry is unchanged", async () => {
    const result = await registerAction("sense28", { ok: true }, form("2027-03-15T15:00:00Z", "2000"));
    expect(result).toMatchObject({ ok: false, updatedQuote: { amountCents: 2500 } });
    expect(startCheckout).not.toHaveBeenCalled();
  });

  it("requires confirmation when an extension price changes even if expiry is unchanged", async () => {
    vi.mocked(getPermitByToken).mockResolvedValue({ endsAt: "2027-03-15T15:00:00Z" } as GuestPermit);
    const result = await extendAction("token", { ok: true }, form("2027-03-16T15:00:00Z", "2000"));
    expect(result).toMatchObject({ ok: false, updatedQuote: { endsAt: "2027-03-16T15:00:00.000Z", amountCents: 2500 } });
    expect(startExtension).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("remembers an extension before redirecting, and cookie failure cannot prevent checkout", async () => {
    const token = `00000000-0000-4000-8000-000000000001.${"a".repeat(43)}`;
    const set = vi.fn();
    vi.mocked(cookies).mockResolvedValue({ get: () => undefined, set } as unknown as Awaited<ReturnType<typeof cookies>>);
    vi.mocked(getPermitByToken).mockResolvedValue({ endsAt: "2027-03-15T15:00:00Z" } as GuestPermit);
    vi.mocked(startExtension).mockResolvedValue({ url: "https://checkout.example/extension" });
    const extensionForm = form("2027-03-16T15:00:00Z"); extensionForm.delete("accepted"); extensionForm.delete("termsVersion");
    await extendAction(token, { ok: true }, extensionForm);
    expect(set).toHaveBeenCalledWith("guest_permits", JSON.stringify([token]), expect.objectContaining({ httpOnly: true, sameSite: "lax", path: "/", maxAge: 31536000 }));
    expect(redirect).toHaveBeenCalledWith("https://checkout.example/extension");
    set.mockImplementation(() => { throw new Error("Cookie unavailable"); });
    vi.mocked(redirect).mockClear();
    await extendAction(token, { ok: true }, form("2027-03-16T15:00:00Z"));
    expect(redirect).toHaveBeenCalledWith("https://checkout.example/extension");
  });
});
