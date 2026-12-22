import { expect, it } from "vitest";
import { resumeSetupStep } from "@/app/staff/setup/steps";
it.each([
  [false, false, false, false, "/staff/setup?step=property"],
  [true, false, false, false, "/staff/setup"],
  [true, true, false, false, "/staff/setup/payments"],
  [true, true, false, true, "/staff/setup/sign"],
  [true, true, true, false, "/staff"],
  [true, true, true, true, "/staff"],
] as const)("resumes saved property state %s %s %s %s at %s", (member, lot, completed, stripe, destination) => {
  expect(resumeSetupStep(member, lot, completed, stripe)).toBe(destination);
});
