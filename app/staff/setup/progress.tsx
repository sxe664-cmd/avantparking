import React from "react";
import { setupStep, setupSteps, type SetupStep } from "./steps";

const total = setupSteps.filter(step => step.number !== null).length;

export function SetupProgress({ step }: { step: SetupStep }) {
  const current = setupStep(step);
  if (current.number === null) return null;
  return <div className="mb-4 grid gap-2">
    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground" aria-label="Setup progress">Step {current.number} of {total}</p>
    <div className="grid grid-cols-5 gap-1.5" aria-hidden="true">
      {Array.from({ length: total }, (_, index) => <span key={index} className={`h-1 rounded-full ${index < current.number! ? "bg-primary" : "bg-muted"}`} />)}
    </div>
  </div>;
}
