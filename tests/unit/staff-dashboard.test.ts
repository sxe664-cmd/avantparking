import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { DashboardFilters } from "../../components/staff/dashboard-filters";
import { afterEach, expect, test, vi } from "vitest";
import { permitTimeLeft } from "../../components/staff/permit-time";
import { startDashboardRefresh } from "../../components/staff/refresh";
import { countdownStage } from "../../lib/countdown";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

test("time left uses minutes, overstay wording and no countdown for unpaid or cancelled permits", () => {
  expect(permitTimeLeft("active", 80 * 60_000, 0)).toBe("1h 20m left");
  expect(permitTimeLeft("active", 1, 0)).toBe("1m left");
  expect(permitTimeLeft("active", 0, 25 * 60_000)).toBe("Ended 25m ago");
  expect(permitTimeLeft("active", 0, 0)).toBe("Just ended");
  for (const status of ["pending", "cancelled", "void"] as const)
    expect(permitTimeLeft(status, 80 * 60_000, 0)).toBe("");
  expect(countdownStage(15 * 60_000, 0, 15)).toBe("expiring");
  expect(countdownStage(15 * 60_000 + 1, 0, 15)).toBe("active");
});

function browser() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = Object.assign(new EventTarget(), { location: { href: "https://parking.test/staff?q=ABC", assign: vi.fn() } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, redirected: false }));
  const nav = { onLine: true };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", nav);
  return { doc, win, nav };
}

test("dashboard refreshes every 30 seconds only visible and online, resumes immediately and cleans up", async () => {
  vi.useFakeTimers();
  const { doc, win, nav } = browser();
  const refresh = vi.fn();
  const stop = startDashboardRefresh(refresh);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  doc.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(30_000);
  win.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  nav.onLine = false;
  await vi.advanceTimersByTimeAsync(30_000);
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  nav.onLine = true;
  win.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  win.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(3);
});

test("error recovery retries every 30 seconds while online even in a hidden tab", async () => {
  vi.useFakeTimers();
  const { doc, win, nav } = browser();
  doc.visibilityState = "hidden";
  const retry = vi.fn();
  const stop = startDashboardRefresh(retry, false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(retry).toHaveBeenCalledTimes(1);
  nav.onLine = false;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(retry).toHaveBeenCalledTimes(1);
  nav.onLine = true;
  win.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(retry).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(retry).toHaveBeenCalledTimes(2);
});

test.each([
  { status: "now" as const, q: "", explicit: false, named: false, clear: false },
  { status: "all" as const, q: "UNPAID", explicit: false, named: false, clear: true },
  { status: "now" as const, q: "UNPAID", explicit: true, named: false, clear: true },
  { status: "all" as const, q: "", explicit: true, named: true, clear: true },
])("search status $status, explicit $explicit preserves the default-search contract", async ({ named, clear, ...props }) => {
  const html = await new Response(await renderToReadableStream(createElement(DashboardFilters, props))).text();
  expect(html.includes('name="status"')).toBe(named);
  expect(html.includes('>Clear<')).toBe(clear);
  expect(html).toContain(`<option value="${props.status}" selected="">`);
  expect(html).toContain("Parked now");
  expect(html).toContain("All statuses");
});


test.each([true, false])("refresh/retry skips gateway failures and recovers (visibleOnly=%s)", async (visibleOnly) => {
  vi.useFakeTimers();
  browser();
  const fetch = vi.mocked(globalThis.fetch);
  fetch.mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new TypeError("offline"));
  const refresh = vi.fn();
  const stop = startDashboardRefresh(refresh, visibleOnly);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("https://parking.test/staff?q=ABC", expect.objectContaining({ method: "HEAD", cache: "no-store" }));
  stop();
});

test("checks do not overlap and a stopped check cannot refresh", async () => {
  vi.useFakeTimers();
  const { win } = browser();
  let resolve!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValue(new Promise<Response>((done) => { resolve = done; }));
  const refresh = vi.fn();
  const stop = startDashboardRefresh(refresh);
  await vi.advanceTimersByTimeAsync(90_000);
  win.dispatchEvent(new Event("online"));
  expect(fetch).toHaveBeenCalledTimes(1);
  stop();
  resolve(new Response());
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).not.toHaveBeenCalled();
});

test("follows the successful login redirect instead of refreshing the dashboard", async () => {
  vi.useFakeTimers();
  const { win } = browser();
  vi.mocked(fetch).mockResolvedValue({ ok: true, redirected: true, url: "https://parking.test/staff/login" } as Response);
  const refresh = vi.fn();
  const stop = startDashboardRefresh(refresh);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(win.location.assign).toHaveBeenCalledWith("https://parking.test/staff/login");
  expect(refresh).not.toHaveBeenCalled();
  stop();
});
