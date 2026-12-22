import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SetupProgress } from "@/app/staff/setup/progress";
it("shows each numbered screen's position and leaves the inbox unnumbered", () => {
  for (const [step, number] of [["account", 1], ["property", 2], ["lot", 3], ["payments", 4], ["sign", 5]] as const) {
    expect(renderToStaticMarkup(<SetupProgress step={step} />)).toContain(`${number} of 5`);
  }
  expect(renderToStaticMarkup(<SetupProgress step="inbox" />)).toBe("");
});
