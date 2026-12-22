export const setupSteps = [
  { id: "account", title: "Create your account", number: 1, href: "/staff/signup" },
  { id: "inbox", title: "Check your inbox", number: null, href: "/staff/signup/check-email" },
  { id: "property", title: "Which property?", number: 2, href: "/staff/setup?step=property" },
  { id: "lot", title: "Your lot", number: 3, href: "/staff/setup" },
  { id: "payments", title: "Get paid", number: 4, href: "/staff/setup/payments" },
  { id: "sign", title: "Your sign is ready", number: 5, href: "/staff/setup/sign" },
] as const;
export type SetupStep = typeof setupSteps[number]["id"];
export function setupStep(id: SetupStep) { return setupSteps.find(step => step.id === id)!; }
export function previousSetupStep(id: SetupStep) { return setupSteps[setupSteps.findIndex(step => step.id === id) - 1]; }
export function resumeSetupStep(member: boolean, lotSaved: boolean, completed = false, stripeSaved = false) {
  if (!member) return setupStep("property").href;
  if (!lotSaved) return setupStep("lot").href;
  if (completed) return "/staff";
  return setupStep(!stripeSaved ? "payments" : "sign").href;
}
