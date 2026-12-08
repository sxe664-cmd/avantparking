import { describe, expect, it } from "vitest";
import { countdownStage, formatCountdown } from "../../components/guest/countdown";
import { readPermitTokens, rememberPermitToken } from "../../components/guest/remembered-permits";
import { verifyPermitToken, createPermitToken } from "../../lib/token";

const token = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}.${"a".repeat(43)}`;

describe("permit countdown", () => {
  it("formats days, seconds and expiry without negative time", () => {
    expect(formatCountdown((27 * 3600 + 12 * 60) * 1000)).toBe("1d 3h 12m left");
    expect(formatCountdown((2 * 3600 + 14 * 60 + 5) * 1000)).toBe("2h 14m 05s left");
    expect(formatCountdown(1)).toBe("0m 01s left");
    expect(formatCountdown(-1000)).toBe("0m 00s left");
  });
  it("crosses reminder and expiry at their exact timestamps, including a sleep jump", () => {
    const end = 3_600_000;
    expect(countdownStage(end, 0, 30)).toBe("active");
    expect(countdownStage(end, 1_800_000, 30)).toBe("expiring");
    expect(countdownStage(end, end, 30)).toBe("expired");
    expect(countdownStage(end, end + 60_000, 30)).toBe("expired");
    expect(countdownStage(end * 2, end, 30)).toBe("active");
  });
});

describe("remembered permit list boundary", () => {
  it("ignores malformed, oversized and non-token entries", () => {
    for (const raw of [undefined, "broken", "{}", '"token"', "x".repeat(4097)]) expect(readPermitTokens(raw)).toEqual([]);
    expect(readPermitTokens(JSON.stringify([null, 1, {}, "tampered", token(1)]))).toEqual([token(1)]);
  });
  it("deduplicates, caps at five and moves an existing permit to the front", () => {
    const raw = JSON.stringify([token(1), token(1), token(2), token(3), token(4), token(5), token(6)]);
    expect(readPermitTokens(raw)).toEqual([1, 2, 3, 4, 5].map(token));
    expect(readPermitTokens(rememberPermitToken(raw, token(3)))).toEqual([3, 1, 2, 4, 5].map(token));
    expect(readPermitTokens(rememberPermitToken(raw, token(7)))).toEqual([7, 1, 2, 3, 4].map(token));
  });
  it("rejects a cookie token with a tampered HMAC at the access boundary", () => {
    const previous = process.env.PERMIT_LINK_SECRET;
    process.env.PERMIT_LINK_SECRET = "guest-return-unit-test-secret";
    try {
      const id = "00000000-0000-4000-8000-000000000001";
      const signed = createPermitToken(id);
      expect(verifyPermitToken(signed)).toBe(id);
      const tampered = signed.slice(0, -1) + (signed.endsWith("a") ? "b" : "a");
      expect(readPermitTokens(JSON.stringify([tampered]))).toEqual([tampered]);
      expect(verifyPermitToken(tampered)).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.PERMIT_LINK_SECRET;
      else process.env.PERMIT_LINK_SECRET = previous;
    }
  });
});
