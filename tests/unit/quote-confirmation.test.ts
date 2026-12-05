import { describe, expect, it } from "vitest";
import { needsQuoteConfirmation } from "../../components/guest/quote-confirmation";
import { quote } from "../../lib/pricing";
import type { Settings } from "../../lib/types";

describe("checkout quote confirmation", () => {
  it("allows up to two minutes of hourly drift in either direction", () => {
    expect(needsQuoteConfirmation("2027-03-14T15:00:00Z", "2027-03-14T15:02:00Z")).toBe(false);
    expect(needsQuoteConfirmation("2027-03-14T15:02:00Z", "2027-03-14T15:00:00Z")).toBe(false);
    expect(needsQuoteConfirmation("2027-03-14T15:00:00Z", "2027-03-14T15:02:01Z")).toBe(true);
  });
  it("requires confirmation when an overnight quote crosses 6 a.m.", () => {
    const settings = { overnightEnabled: true, overnightDurations: [1], nightlyRateCents: 2500, timezone: "America/New_York", checkoutTime: "11:00" } as Settings;
    const shown = quote(settings, "overnight", 1, "2027-03-14T09:59:00Z");
    const current = quote(settings, "overnight", 1, "2027-03-14T10:00:00Z");
    expect(needsQuoteConfirmation(shown.endsAt, current.endsAt)).toBe(true);
  });
  it.each(["", "not a date"])("requires confirmation for an invalid submitted expiry %j", (shown) => {
    expect(needsQuoteConfirmation(shown, "2027-03-14T15:00:00Z")).toBe(true);
  });
});
