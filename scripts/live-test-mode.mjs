// Book 1 h, extend 1 h from a fresh permit link, then staff refunds both against SITE in Stripe test mode.
// Required env: STAFF_EMAIL, STAFF_PASSWORD, STRIPE_MODE=test; optional: SITE, RUN_TAG, HEADED, OUT.
// Leaves an active test permit that staff may cancel.
import { chromium } from "@playwright/test";
import { expect as playwrightExpect } from "@playwright/test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { STAFF_EMAIL, STAFF_PASSWORD } = process.env;
const plate = process.env.RUN_TAG ?? `LV${randomInt(10000).toString().padStart(4, "0")}`;
const output = resolve(process.env.OUT ?? join(tmpdir(), "avantparking-live-run"));
const expect = playwrightExpect.configure({ timeout: 45000 });
let browser, page, site, permitUrl, initialEnd, extendedEnd, refunds = 0;
let step = "environment validation";

async function pay(screenshot) {
  await page.waitForURL(url => url.hostname === "checkout.stripe.com", { timeout: 60000 });
  // Stripe puts the session ID in the Checkout URL; only test-mode sessions start with cs_test_.
  if (!/\/cs_test_/.test(new URL(page.url()).pathname)) throw new Error("Refusing to pay: Stripe Checkout is not in test mode");
  let payButton;
  await expect.poll(async () => {
    for (const frame of page.frames()) {
      const b = frame.locator('button[type="submit"], [data-testid="hosted-payment-submit-button"]').first();
      if (await b.isVisible().catch(() => false)) { payButton = b; return true; }
    }
    console.error("frames:", page.frames().map(f => f.url().slice(0, 80)).join(" | "));
    return false;
  }, { timeout: 45000, message: "Stripe pay button not found in any frame" }).toBe(true);
  await page.screenshot({ path: join(output, screenshot), fullPage: true });
  // Capture the original payment choices before selecting Card or entering anything.
  if (!await page.locator("#cardNumber").isVisible()) {
    const card = page.getByRole("radio", { name: /Card/i });
    if (await card.count()) await card.first().click();
    else if (await page.getByText("Card", { exact: true }).count())
      await page.getByText("Card", { exact: true }).first().click();
  }
  const email = page.locator("#email");
  if (await email.isVisible()) await email.fill("parking-live-test@example.com");
  const country = page.locator("select#billingCountry");
  if (await country.isVisible()) await country.selectOption("US");
  for (const [selector, value, required] of [
    ["input[placeholder*='Card number'], #cardNumber", "4242424242424242", true],
    ["input[placeholder*='MM'], #cardExpiry", "12/34", true],
    ["input[placeholder*='Security code'], input[placeholder='CVC'], #cardCvc", "123", true],
    ["input[placeholder*='First and last name'], #billingName", "Live Test", false],
    ["input[placeholder*='ZIP'], #billingPostalCode", "10001", false],
  ]) {
    let field;
    try {
      await expect.poll(async () => {
        for (const frame of page.frames()) {
          const candidate = frame.locator(selector).first();
          if (await candidate.isVisible()) { field = candidate; return true; }
        }
        return false;
      }, { timeout: required ? 30000 : 5000, message: `Stripe field ${selector} not found or visible` }).toBe(true);
    } catch {
      if (required) throw new Error(`Stripe checkout: required input ${selector} not found in the page or its frames`);
    }
    if (field) await field.fill(value);
  }
  await payButton.click();
  await page.waitForURL(url => url.origin === site && /^\/p\/[^/]+$/.test(url.pathname)
    && Boolean(url.searchParams.get("session_id")), { timeout: 90000 });
  await expect(page.getByText("Active", { exact: true })).toBeVisible({ timeout: 90000 });
}

async function endTime() {
  const text = (await page.locator("dl > div").filter({
    has: page.getByText("Valid until", { exact: true }),
  }).locator("dd").innerText()).trim();
  assert(Number.isFinite(Date.parse(text)), `Cannot parse displayed end time: ${text}`);
  return text;
}

try {
  assert.equal(process.env.STRIPE_MODE, "test", "Refusing to run: STRIPE_MODE=test is required (test card only)");
  assert(STAFF_EMAIL && STAFF_PASSWORD, "STAFF_EMAIL and STAFF_PASSWORD are required");
  assert(/^[a-z0-9]{2,8}$/i.test(plate), "RUN_TAG must be 2â€“8 letters/numbers");
  const target = new URL(process.env.SITE ?? "https://avantparking.vercel.app");
  assert(["https:", "http:"].includes(target.protocol) && !target.username && !target.password,
    "SITE must be an HTTP(S) URL without credentials");
  site = target.origin;
  const repo = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  // Check the nearest existing ancestor too, so OUT cannot enter the repo through a symlink.
  let ancestor = output;
  while (true) {
    try {
      ancestor = await realpath(ancestor);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      ancestor = dirname(ancestor);
    }
  }
  for (const path of [output, ancestor]) {
    const location = relative(repo, path);
    assert(isAbsolute(location) || location === ".." || location.startsWith(".." + sep),
      "OUT must be outside the repository");
  }
  await mkdir(output, { recursive: true });
  step = "launch browser";
  browser = await chromium.launch({ headless: process.env.HEADED !== "1" });
  page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(45000);
  page.setDefaultNavigationTimeout(90000);

  step = "initial registration";
  await page.goto(site + "/");
  await page.getByLabel(/^License plate/).fill(plate);
  await page.getByLabel(/^Vehicle make/).fill("Test");
  await page.getByLabel(/^Email address/).fill("parking-live-test@example.com");
  await page.getByLabel(/^Phone number/).fill("5555550100");
  await page.getByRole("radio", { name: "Hourly", exact: true }).check();
  // The hourly form starts at 60 minutes; Home also resets an adjustable dial to its minimum.
  const dial = page.getByRole("slider", { name: "Parking duration" });
  if (await dial.count()) {
    await dial.press("Home");
    await expect(dial).toHaveValue("60");
  }
  await expect(page.locator('input[name="quantity"]')).toHaveValue("60");
  await page.getByRole("button", { name: /Continue to payment/ }).click();
  step = "initial Stripe payment";
  await pay("1-checkout.png");
  permitUrl = new URL(page.url()).origin + new URL(page.url()).pathname;
  initialEnd = await endTime();
  await page.screenshot({ path: join(output, "2-permit.png"), fullPage: true });

  step = "extension from fresh permit link";
  // A fresh context proves the permit link works without the registration cookie.
  page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
  page.setDefaultTimeout(45000);
  page.setDefaultNavigationTimeout(90000);
  await page.goto(permitUrl);
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  assert.equal(await endTime(), initialEnd, "Fresh permit link changed the initial end time");
  await page.getByRole("radio", { name: "Hourly", exact: true }).check();
  const extensionDial = page.getByRole("slider", { name: "Parking duration" });
  if (await extensionDial.count()) await extensionDial.press("Home");
  await expect(page.locator('input[name="quantity"]')).toHaveValue("60");
  await page.getByRole("button", { name: /Pay for extension/ }).click();
  step = "extension Stripe payment";
  await pay("3-extend-checkout.png");
  await expect.poll(endTime, { timeout: 90000 }).not.toBe(initialEnd);
  extendedEnd = await endTime();
  assert.equal(Date.parse(extendedEnd) - Date.parse(initialEnd), 3600000,
    `Extension must add exactly one hour: ${initialEnd} -> ${extendedEnd}`);
  await page.screenshot({ path: join(output, "4-extended.png"), fullPage: true });

  step = "staff sign in";
  await page.goto(site + "/staff/login");
  await page.getByLabel("Email", { exact: true }).fill(STAFF_EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(STAFF_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Parking dashboard" })).toBeVisible({ timeout: 60000 });
  step = "find paid permit";
  await page.getByLabel("Search by plate, room, email or code").fill(plate);
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("link", { name: new RegExp(`Open permit .*${plate}`, "i") }).click();
  const detail = page.getByRole("dialog");
  const orders = detail.locator("section").filter({ has: page.getByRole("heading", { name: "Orders", exact: true }) });
  await expect(orders.getByText("Paid", { exact: true })).toHaveCount(2);
  await expect(orders.getByRole("button", { name: "Refund", exact: true })).toHaveCount(2);
  page.on("dialog", dialog => dialog.type() === "confirm" && /^Refund /.test(dialog.message())
    ? dialog.accept() : dialog.dismiss());
  for (let n = 0; n < 2; n++) {
    step = `full refund ${n + 1} of 2`;
    await orders.getByRole("button", { name: "Refund", exact: true }).first().click();
    const amount = detail.getByLabel("Refund amount (USD)");
    const maximum = await amount.getAttribute("max");
    assert(maximum && Number(maximum) > 0, "Refund form has no positive full refundable amount");
    await amount.fill(maximum);
    await detail.getByLabel("Reason", { exact: true }).fill("live test");
    await detail.getByRole("button", { name: "Refund payment", exact: true }).click();
    await expect(amount).toHaveCount(0, { timeout: 90000 });
    await expect(orders.getByRole("button", { name: "Refund", exact: true })).toHaveCount(1 - n, { timeout: 90000 });
    const refundSection = detail.locator("section").filter({ has: page.getByRole("heading", { name: "Refunds", exact: true }) });
    await expect(refundSection.getByText("Succeeded", { exact: true })).toHaveCount(n + 1, { timeout: 90000 });
    refunds++;
  }
  await page.screenshot({ path: join(output, "5-refunded.png"), fullPage: true });
  console.log(JSON.stringify({ permitUrl, plate, initialEnd, extendedEnd, refunds, ok: true }));
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [STAFF_EMAIL, STAFF_PASSWORD].filter(Boolean)) message = message.replaceAll(secret, "[redacted]");
  console.error(JSON.stringify({ ok: false, step, error: message }));
  if (page && !page.isClosed()) {
    try { await page.screenshot({ path: join(output, "fail.png"), fullPage: true, timeout: 10000 }); }
    catch { console.error("Could not save fail.png"); }
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
}
