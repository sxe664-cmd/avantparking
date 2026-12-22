import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { TERMS_TEMPLATE, TERMS_VERSION } from "../../components/guest/quote-confirmation";
it("requires a version bump when the full terms change", () => {
  const fingerprints: Record<string, string> = { "2026-12-21": "3b9a42f7edfbe7e3e089814610704bf6d14947dba3f77e5b5ebc10d12e2dbc11" };
  expect(createHash("sha256").update(JSON.stringify(TERMS_TEMPLATE)).digest("hex")).toBe(fingerprints[TERMS_VERSION]);
});
