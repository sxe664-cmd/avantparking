import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/(guest)/[property]/logo/route";
import StaffLayout from "@/app/staff/(app)/layout";
import SignagePage from "@/app/staff/(app)/signage/page";
import { GuestShell } from "@/components/guest/shell";

const { read, brand, qr } = vi.hoisted(() => ({
  read: vi.fn(), brand: { slug: "hotel", name: "Hotel & Spa", hasLogo: true },
  qr: vi.fn(async (slug: string) => ({ url: `https://parking.example/${slug}`, png: "data:image/png;base64,AA==" })),
}));
vi.mock("@/lib/db", () => ({ unscopedQuery: read, query: async () => [brand] }));
vi.mock("@/lib/server/auth", () => ({ withStaff: (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/components/staff/settings/qr-code", () => ({ getGuestQrCode: qr }));
vi.mock("@/components/staff/auth-forms", () => ({ SignOutButton: () => null }));
vi.mock("@/components/staff/staff-nav", () => ({ StaffNav: () => null }));
vi.mock("@/components/staff/settings/qr-controls", () => ({ PrintSign: () => null }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ hourlyEnabled: true, hourlyRateCents: 450, overnightEnabled: false, nightlyRateCents: 2000 }) }));
vi.mock("next/image", () => ({ default: ({ src, alt, width, height }: { src: string | { src: string }; alt: string; width: number; height: number }) =>
  // eslint-disable-next-line @next/next/no-img-element
  <img src={typeof src === "string" ? src : src.src} alt={alt} width={width} height={height} /> }));

beforeEach(() => { read.mockReset(); brand.hasLogo = true; });
const logo = (property: string) => GET(new Request(`https://parking.example/${property}/logo`), { params: Promise.resolve({ property }) });
it("serves the public logo bytes with MIME, nosniff and a one-minute cache", async () => {
  read.mockResolvedValue([{ bytes: Buffer.from([1, 2, 3]), type: "image/webp" }]);
  const response = await logo("hotel");
  expect(response.status).toBe(200);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
  expect(response.headers.get("Content-Type")).toBe("image/webp");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, must-revalidate");
});
it.each(["staff", "api", "Bad_slug", "", "unknown", "no-logo"])("returns 404 for %s", async (slug) => {
  read.mockResolvedValue([]);
  const response = await logo(slug);
  expect(response.status).toBe(404);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});
it("shows the property logo in the staff header and printed sign, without repeating the name it already carries", async () => {
  for (const markup of [renderToStaticMarkup(await StaffLayout({ children: null })), renderToStaticMarkup(await SignagePage())]) {
    // The name is in the logo's alt text, not repeated as visible text.
    expect(markup).not.toMatch(/>Hotel &amp; Spa</);
    expect(markup).toContain('src="/hotel/logo"');
    expect(markup).toContain('alt="Hotel &amp; Spa"');
  }
  expect(qr).toHaveBeenCalledWith("hotel");
  const sign = renderToStaticMarkup(await SignagePage());
  // The QR code carries the address, so the sign does not print it.
  expect(sign).not.toContain(">parking.example/hotel</p>");
  // The printed sign states only the rates the property offers.
  expect(sign).toContain("$4.50 per hour");
  expect(sign).not.toContain("per night");
});
it("links the guest header to its property and keeps the fallback accessible", () => {
  for (const hasLogo of [true, false]) {
    const markup = renderToStaticMarkup(<GuestShell brand={{ ...brand, hasLogo }}>Parking</GuestShell>);
    expect(markup).toContain('href="/hotel"');
    expect(markup).toContain(hasLogo ? 'alt="Hotel &amp; Spa"' : 'alt="AvantStay"');
    // The name shows as text only beside the AvantStay fallback; a property logo already says it.
    expect(markup.includes(">Hotel &amp; Spa</span>")).toBe(!hasLogo);
    expect(markup.includes('src="/hotel/logo"')).toBe(hasLogo);
  }
  expect(renderToStaticMarkup(<GuestShell>Parking</GuestShell>)).toContain('alt="AvantStay"');
});

it("keeps the property name on staff screens when using the AvantStay fallback", async () => {
  brand.hasLogo = false;
  for (const markup of [renderToStaticMarkup(await StaffLayout({ children: null })), renderToStaticMarkup(await SignagePage())]) {
    expect(markup).toMatch(/>Hotel &amp; Spa<\/(span|p)>/);
    expect(markup).not.toContain('src="/hotel/logo"');
    expect(markup).toContain('alt="AvantStay"');
  }
});
