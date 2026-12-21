import { expect, it } from "vitest";
import { resumeSetupStep } from "@/app/staff/setup/steps";
it.each([
  [false, false, false, false, false, "/staff/setup?step=property"],
  [true, false, false, false, false, "/staff/setup"],
  [true, true, false, false, false, "/staff/setup/payments"],
  [true, true, false, true, false, "/staff/setup/email"],
  [true, true, false, true, true, "/staff/setup/sign"],
  [true, true, true, false, false, "/staff"],
  [true, true, true, true, true, "/staff"],
] as const)("resumes saved property state %s %s %s %s %s at %s", (member, lot, completed, stripe, mail, destination) => {
  expect(resumeSetupStep(member, lot, completed, stripe, mail)).toBe(destination);
});
