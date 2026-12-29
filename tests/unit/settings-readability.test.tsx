import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SettingsForm } from "@/components/staff/settings/settings-form";
import { PaymentsForm } from "@/components/staff/settings/payments-form";
import { saveSettings } from "@/app/staff/(app)/settings/actions";
import type { Settings } from "@/lib/types";

const { update } = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("@/lib/server/settings", () => ({ updateSettings: update }));
vi.mock("@/lib/server/auth", () => ({ withStaff: (fn: (staff: { userId: string }) => unknown) => fn({ userId: "staff-1" }) }));
vi.mock("@/lib/server/staff", () => ({ removeStaff: vi.fn(), restoreStaff: vi.fn() }));
vi.mock("@/lib/server/incidents", () => ({ reportIncident: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createAuthClient: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/app/staff/(app)/settings/payment-actions", () => ({ savePaymentAccount: vi.fn() }));

let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); page = await browser.newPage({ viewport: { width: 390, height: 844 } }); });
afterAll(async () => { await browser?.close(); });
const settings: Settings = {
  id: 1, propertyName: "Hotel", capacity: 20, timezone: "America/New_York",
  hourlyRateCents: 300, nightlyRateCents: 2000, hourlyEnabled: true, overnightEnabled: true,
  hourlyMaxHours: 4, overnightDurations: [1, 2, 3], reminderMinutes: 30,
  notifyExpiring: true, notifyExpired: true,
};
const zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "UTC"];
const form = () => renderToStaticMarkup(<SettingsForm settings={settings} timezones={zones} qrSection={<section>QR code</section>} />);

it("saves every field in the grouped settings form through its single save", async () => {
  await page.setContent(form());
  const save = page.getByRole("button", { name: "Save settings", exact: true });
  await expect(save.count()).resolves.toBe(1);
  const group = page.getByRole("group", { name: "Property, rates and notifications" });
  expect(await group.getByRole("button", { name: "Save settings", exact: true }).count()).toBe(1);
  expect(await page.getByLabel("Property name", { exact: true }).count()).toBe(0);
  expect(await page.getByLabel("Pay within (minutes)").count()).toBe(0);
  expect(await page.getByLabel("Directions to the lot").count()).toBe(0);
  expect(await page.getByLabel("Front desk email for guest replies").count()).toBe(0);
  expect(await page.getByLabel("Overnight checkout time").count()).toBe(0);
  await page.getByLabel("Hourly rate (USD)").fill("9.00");
  const entries = await save.evaluate(button => Array.from(new FormData((button as HTMLButtonElement).form!).entries()));
  const data = new FormData();
  for (const [key, value] of entries) data.append(key, String(value));
  expect(data.has("checkoutTime")).toBe(false);
  data.set("checkoutTime", "12:00");
  expect(await saveSettings(data)).toEqual({ ok: true });
  expect(update).toHaveBeenLastCalledWith({
    capacity: 20, timezone: "America/New_York",
    hourlyRateCents: 900, nightlyRateCents: 2000, hourlyEnabled: true, overnightEnabled: true,
    hourlyMaxHours: 4, overnightDurations: [1, 2, 3], reminderMinutes: 30,
    notifyExpiring: true, notifyExpired: true,
  }, "staff-1");
});

it("shows friendly US time zones while submitting the IANA value", async () => {
  await page.setContent(form());
  const select = page.getByLabel("Time zone");
  for (const [value, label] of [
    ["America/New_York", "Eastern Time (New York)"], ["America/Chicago", "Central Time (Chicago)"],
    ["America/Denver", "Mountain Time (Denver)"], ["America/Phoenix", "Mountain Time (Phoenix, no daylight saving)"],
    ["America/Los_Angeles", "Pacific Time (Los Angeles)"], ["America/Anchorage", "Alaska Time (Anchorage)"],
    ["Pacific/Honolulu", "Hawaii Time (Honolulu)"],
  ]) {
    await select.selectOption({ label });
    expect(await select.inputValue()).toBe(value);
  }
  expect(await select.getByRole("option", { name: "UTC", exact: true }).count()).toBe(1);
});

it.each([
  [false, true, null, "Test mode \u00b7 Taking payments"],
  [true, true, null, "Live \u00b7 Taking payments"],
  [true, false, "Webhook not registered yet", "Live \u00b7 Not taking payments: Completing the payment connection. We retry within five minutes."],
  [false, false, "requirements.pending_verification", "Test mode \u00b7 Not taking payments: Stripe is reviewing your account. Check your Stripe dashboard."],
  [true, false, "requirements.past_due", "Live \u00b7 Not taking payments: Complete the account requirements in your Stripe dashboard."],
] as const)("shows one colored payment status for live=%s enabled=%s reason=%s", async (livemode, chargesEnabled, detailsReason, label) => {
  await page.setContent(renderToStaticMarkup(<PaymentsForm account={{ propertyId: 1, livemode, chargesEnabled, detailsReason, stripeAccountId: "acct_1", updatedAt: "" }} />));
  const status = page.getByRole("status").first();
  expect(await status.textContent()).toBe(label);
  expect(await status.locator("[data-slot=badge]").count()).toBe(1);
  expect(await status.locator("[data-slot=badge]").getAttribute("class")).toContain(chargesEnabled ? "text-success" : "text-warning");
});



it("keeps the payment status unchanged when no key is saved", async () => {
  await page.setContent(renderToStaticMarkup(<PaymentsForm account={null} />));
  expect(await page.getByRole("status").innerText()).toBe("Not taking payments: Connect your Stripe account.");
});
