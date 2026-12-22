import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SettingsForm } from "@/components/staff/settings/settings-form";
import { PaymentsForm } from "@/components/staff/settings/payments-form";
import { StaffList } from "@/components/staff/settings/staff-list";
import { saveSettings } from "@/app/staff/(app)/settings/actions";
import type { LotSettings } from "@/lib/server/settings";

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
const settings: LotSettings = {
  id: 1, propertyName: "Hotel", capacity: 20, timezone: "America/New_York", checkoutTime: "11:00",
  hourlyRateCents: 300, nightlyRateCents: 2000, hourlyEnabled: true, overnightEnabled: true,
  hourlyDurations: [1, 2, 4], overnightDurations: [1, 2, 3], reminderMinutes: 30,
  notifyExpiring: true, notifyExpired: true, lotDirections: "North entrance", replyTo: "desk@example.test",
};
const zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "UTC"];
const form = () => renderToStaticMarkup(<SettingsForm settings={settings} timezones={zones} qrSection={<section>QR code</section>} />);

it("saves every field in the grouped settings form through its single save", async () => {
  await page.setContent(form());
  const save = page.getByRole("button", { name: "Save settings", exact: true });
  await expect(save.count()).resolves.toBe(1);
  const group = page.getByRole("group", { name: "Property, rates and notifications" });
  expect(await group.getByRole("button", { name: "Save settings", exact: true }).count()).toBe(1);
  await page.getByLabel("Property name", { exact: true }).fill("Updated Hotel");
  expect(await page.getByLabel("Pay within (minutes)").count()).toBe(0);
  await page.getByLabel("Directions to the lot").fill("South entrance");
  const replyTo = page.getByLabel("Front desk email for guest replies", { exact: true });
  expect(await replyTo.inputValue()).toBe("desk@example.test");
  expect(await replyTo.getAttribute("type")).toBe("email");
  expect(await replyTo.getAttribute("required")).toBeNull();
  expect(await page.getByText("Guests who reply to a parking email reach this address. Leave empty to skip.", { exact: true }).count()).toBe(1);
  await replyTo.fill("updated-desk@example.test");
  await page.getByLabel("Hourly rate (USD)").fill("9.00");
  const entries = await save.evaluate(button => Array.from(new FormData((button as HTMLButtonElement).form!).entries()));
  const data = new FormData();
  for (const [key, value] of entries) data.append(key, String(value));
  expect(await saveSettings(data)).toEqual({ ok: true });
  expect(update).toHaveBeenLastCalledWith({
    propertyName: "Updated Hotel", capacity: 20, timezone: "America/New_York", checkoutTime: "11:00",
    hourlyRateCents: 900, nightlyRateCents: 2000, hourlyEnabled: true, overnightEnabled: true,
    hourlyDurations: [1, 2, 4], overnightDurations: [1, 2, 3], reminderMinutes: 30,
    notifyExpiring: true, notifyExpired: true, lotDirections: "South entrance", replyTo: "updated-desk@example.test",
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

it("shows email once when it is the name, keeps distinct names and marks you", async () => {
  await page.setContent(renderToStaticMarkup(<StaffList currentUserId="a" members={[
    { userId: "a", name: "desk@example.com", email: "desk@example.com" },
    { userId: "b", name: "Sam", email: "sam@example.com" },
    { userId: "c", name: "", email: "night@example.com" },
  ]} removedMembers={[{ userId: "d", name: "old@example.com", email: "old@example.com" }]} />));
  for (const email of ["desk@example.com", "sam@example.com", "night@example.com", "old@example.com"]) {
    expect(await page.getByText(email, { exact: email !== "desk@example.com" }).count()).toBe(1);
  }
  expect(await page.getByText("desk@example.com (you)", { exact: true }).count()).toBe(1);
  expect(await page.getByText("Sam", { exact: true }).count()).toBe(1);
});


it("keeps the payment status unchanged when no key is saved", async () => {
  await page.setContent(renderToStaticMarkup(<PaymentsForm account={null} />));
  expect(await page.getByRole("status").innerText()).toBe("Not taking payments: Connect your Stripe account.");
});
