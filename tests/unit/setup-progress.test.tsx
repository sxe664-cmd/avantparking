import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SetupProgress } from "@/app/staff/setup/progress";
it("shows each numbered screen's position and leaves the inbox unnumbered", () => {
  for (const [step, number] of [["account", 1], ["property", 2], ["lot", 3], ["payments", 4], ["email", 5], ["sign", 6]] as const) {
    expect(renderToStaticMarkup(<SetupProgress step={step} />)).toContain(`${number} of 6`);
  }
  expect(renderToStaticMarkup(<SetupProgress step="inbox" />)).toBe("");
});
