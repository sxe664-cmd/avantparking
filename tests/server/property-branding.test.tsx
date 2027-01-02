import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/(guest)/[property]/logo/route";
import StaffLayout from "@/app/staff/(app)/layout";
import SignagePage from "@/app/staff/(app)/signage/page";
import { GuestShell } from "@/components/guest/shell";
import { useTestProperty as setProperty } from "@/lib/db";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";

const { brand, qr } = vi.hoisted(() => ({
  brand: { slug: "hotel", name: "Hotel & Spa", hasLogo: true },
  qr: vi.fn(async (slug: string) => ({ url: `https://parking.example/${slug}`, png: "data:image/png;base64,AA==" })),
}));
vi.mock("@/lib/server/auth", () => ({ withStaff: (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/components/staff/settings/qr-code", () => ({ getGuestQrCode: qr }));
vi.mock("@/components/staff/auth-forms", () => ({ SignOutButton: () => null }));
vi.mock("@/components/staff/staff-nav", () => ({ StaffNav: () => null }));
vi.mock("@/components/staff/settings/qr-controls", () => ({ PrintSign: () => null }));
vi.mock("@/lib/server/settings", () => ({ getSettings: async () => ({ hourlyEnabled: true, hourlyRateCents: 450, overnightEnabled: false, nightlyRateCents: 2000 }) }));
vi.mock("next/image", () => ({ default: ({ src, alt, width, height }: { src: string | { src: string }; alt: string; width: number; height: number }) =>
  // eslint-disable-next-line @next/next/no-img-element
  <img src={typeof src === "string" ? src : src.src} alt={alt} width={width} height={height} /> }));

let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
  sql.query("UPDATE main.properties SET slug=$1,name=$2,logo=$3,logo_type='image/webp' WHERE id=1", [brand.slug, brand.name, Buffer.from([1, 2, 3])]);
  sql.query("UPDATE main.properties SET slug='no-logo' WHERE id=101");
  setProperty(1);
});
afterEach(() => { setProperty(undefined); sql.close(); db.stop(); });
const logo = (property: string) => GET(new Request(`https://parking.example/${property}/logo`), { params: Promise.resolve({ property }) });
it("serves the public logo bytes with MIME, nosniff and a one-minute cache", async () => {
  const response = await logo("hotel");
  expect(response.status).toBe(200);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
  expect(response.headers.get("Content-Type")).toBe("image/webp");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, must-revalidate");
});
it.each(["staff", "api", "Bad_slug", "", "unknown", "no-logo"])("returns 404 for %s", async (slug) => {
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
  sql.query("UPDATE main.properties SET logo=NULL,logo_type=NULL WHERE id=1");
  for (const markup of [renderToStaticMarkup(await StaffLayout({ children: null })), renderToStaticMarkup(await SignagePage())]) {
    expect(markup).toMatch(/>Hotel &amp; Spa<\/(span|p)>/);
    expect(markup).not.toContain('src="/hotel/logo"');
    expect(markup).toContain('alt="AvantStay"');
  }
});
