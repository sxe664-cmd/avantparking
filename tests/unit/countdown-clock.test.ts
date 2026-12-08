import { expect, test, vi } from "vitest";
import { countdownStage, startServerClock } from "../../components/guest/countdown";

test("a phone two hours ahead keeps the permit active until server-based expiry", () => {
  const serverNow = Date.parse("2026-12-08T14:00:00Z");
  const endsAt = serverNow + 60_000;
  vi.useFakeTimers();
  try {
    vi.setSystemTime(serverNow + 2 * 60 * 60_000);
    const now = startServerClock(serverNow);
    vi.advanceTimersByTime(30_000);
    expect(countdownStage(endsAt, now(), 0)).toBe("active");
    expect(now()).toBe(serverNow + 30_000);
    expect(startServerClock(serverNow)()).toBe(now());
    vi.advanceTimersByTime(30_000);
    expect(countdownStage(endsAt, now(), 0)).toBe("expired");
  } finally {
    vi.useRealTimers();
  }
});
