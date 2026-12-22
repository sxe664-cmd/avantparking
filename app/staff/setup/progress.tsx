import React from "react";
import { setupStep, type SetupStep } from "./steps";
export function SetupProgress({ step }: { step: SetupStep }) {
  const current = setupStep(step);
  return current.number === null ? null : <p className="mb-3 text-sm text-muted-foreground" aria-label="Setup progress">{current.number} of 5</p>;
}
