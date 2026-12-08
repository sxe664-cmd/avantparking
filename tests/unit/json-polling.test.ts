import { afterEach, expect, test, vi } from "vitest";
import { startJsonPolling } from "../../lib/use-json-polling";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function browser() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  const nav = { onLine: true };
  const fetch = vi.fn();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", nav);
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers();
  return { doc, win, nav, fetch };
}

function parse(value: unknown) {
  if (typeof value !== "number") throw new Error("Expected a number");
  return value;
}

test("polls JSON, retains the last good data through failures, and recovers", async () => {
  const { fetch } = browser();
  fetch.mockResolvedValueOnce(Response.json(10))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response("<html>Sign in</html>"))
    .mockResolvedValueOnce(Response.json({ unexpected: true }))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json(20));
  const report = vi.fn();
  const { stop } = startJsonPolling("/status", 30_000, parse, report);
  await vi.advanceTimersByTimeAsync(180_000);
  expect(report.mock.calls.map(([result]) => [result.data, result.stale])).toEqual([
    [10, false], [10, true], [10, true], [10, true], [10, true], [20, false],
  ]);
  expect(fetch).toHaveBeenCalledWith("/status", expect.objectContaining({ cache: "no-store" }));
  stop();
});

test("pauses in the background, resumes on recovery and never overlaps requests", async () => {
  const { doc, win, nav, fetch } = browser();
  let resolve!: (response: Response) => void;
  fetch.mockReturnValue(new Promise<Response>((done) => { resolve = done; }));
  const report = vi.fn();
  const { stop, check } = startJsonPolling("/status", 30_000, parse, report);
  doc.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).not.toHaveBeenCalled();
  nav.onLine = false;
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).not.toHaveBeenCalled();
  nav.onLine = true;
  win.dispatchEvent(new Event("online"));
  void check();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  stop();
  report.mockClear();
  resolve(Response.json(10));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(report).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});
