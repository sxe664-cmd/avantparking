import { describe, expect, it } from "vitest";
import { guestPortalUrl } from "@/components/staff/settings/portal-url";

describe("guestPortalUrl", () => {
  it("uses only the configured site origin and targets its root", () => {
    expect(guestPortalUrl("https://parking.example")).toBe("https://parking.example/");
    expect(guestPortalUrl("https://parking.example/staff?rate=400&capacity=12#settings"))
      .toBe("https://parking.example/");
    expect(guestPortalUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
    expect(guestPortalUrl("https://other.example")).toBe("https://other.example/");
  });

  it("does not invent a target without a valid public site address", () => {
    expect(guestPortalUrl(undefined)).toBeNull();
    expect(guestPortalUrl(" ")).toBeNull();
    expect(guestPortalUrl("parking.example")).toBeNull();
    expect(guestPortalUrl("ftp://parking.example")).toBeNull();
  });
});
