import { createElement, type ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ParkingForm } from "@/components/guest/parking-form";
import { LoginForm } from "@/components/staff/auth-forms";
import { NewPermit } from "@/components/staff/new-permit";
import { PermitDetailSheet } from "@/components/staff/permit-detail";
import { SettingsForm } from "@/components/staff/settings/settings-form";
import type { PermitDetail, Settings } from "@/lib/types";

const { serverReference, dialogState } = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { createServerReference } = createRequire(import.meta.url)(
    "next/dist/compiled/react-server-dom-webpack/client.node",
  ) as { createServerReference: (id: string) => unknown };
  return { serverReference: createServerReference, dialogState: { value: undefined as true | "vehicle" | undefined } };
});

vi.mock("@/app/staff/login/actions", () => ({ signIn: serverReference("signIn") }));
vi.mock("@/app/(guest)/actions", () => ({
  registerAction: serverReference("register"),
  extendAction: serverReference("extend"),
}));
vi.mock("@/app/staff/(app)/settings/actions", () => ({ saveSettings: vi.fn() }));
vi.mock("@/app/staff/actions", () => ({
  createPermit: vi.fn(), correctVehicle: vi.fn(), extendPermit: vi.fn(),
  cancelStaffPermit: vi.fn(), refundPayment: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), useParams: () => ({ property: "sense28" }) }));

// Render the dialog forms in their interactive state without a browser portal.
vi.mock("@/components/ui/dialog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/dialog")>(),
  DialogContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/components/ui/sheet", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/sheet")>(),
  SheetContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState(initial: unknown) {
      const override = (initial === false && dialogState.value === true)
        || (initial === null && dialogState.value === "vehicle");
      if (!override) return react.useState(initial);
      const value = dialogState.value;
      dialogState.value = undefined;
      return react.useState(value);
    },
  };
});

const now = "2026-12-05T18:00:00Z";
const settings: Settings = {
  id: 1, propertyName: "Hotel", capacity: 20, hourlyRateCents: 500, nightlyRateCents: 2000,
  hourlyEnabled: true, overnightEnabled: true, hourlyMaxHours: 1, overnightDurations: [1],
  checkoutTime: "11:00", timezone: "America/New_York", reminderMinutes: 15,
  notifyExpiring: false, notifyExpired: false,
};
const permit: PermitDetail = {
  id: "permit", code: "ABC", plate: "TEST123", email: "guest@example.com",
  make: null, startsAt: now, endsAt: "2026-12-05T20:00:00Z", status: "active",
  mode: "hourly", source: "manual", createdAt: now, createdBy: null, cancelledAt: null,
  cancelReason: null, orders: [], refunds: [], audit: [], notifications: [],
};

test.each([
  { name: "staff login", form: createElement(LoginForm), field: "password" },
  { name: "parking settings", form: createElement(SettingsForm, { settings, timezones: ["America/New_York"], qrSection: null }), field: "capacity" },
  { name: "guest registration", form: createElement(ParkingForm, { settings, initialNow: now, register: serverReference("register") as never }), field: "email" },
  { name: "guest extension", form: createElement(ParkingForm, { settings, initialNow: now, extension: { token: "test-token", endsAt: permit.endsAt } }), field: "quantity" },
  { name: "new permit", form: createElement(NewPermit, { settings, serverNow: 0 }), field: "email", state: true as const },
  { name: "permit detail", form: createElement(PermitDetailSheet, { permit, closeHref: "/staff", status: "active", timezone: settings.timezone }), field: "plate", state: "vehicle" as const },
])("$name renders a POST form before hydration", async ({ form, field, state }) => {
  dialogState.value = state;
  const html = await new Response(await renderToReadableStream(form)).text();
  expect(html).toContain(`name="${field}"`);
  const forms = html.match(/<form\b[^>]*>/gi);
  expect(forms).toHaveLength(1);
  expect(forms?.[0]).toMatch(/\bmethod="post"/i);
  expect(html).not.toMatch(/\bformmethod="get"/i);
});


test.each([2, 5, 24])('guest duration dial ends at the configured %i-hour maximum', async (hourlyMaxHours) => {
  const html = await new Response(await renderToReadableStream(createElement(ParkingForm, {
    settings: { ...settings, hourlyMaxHours }, initialNow: now, register: serverReference('register') as never,
  }))).text();
  const range = html.match(/<input\b[^>]*type="range"[^>]*>/)?.[0];
  expect(range).toBeDefined();
  expect(range).toContain('max="' + hourlyMaxHours * 60 + '"');
  expect(range).toContain('min="60"');
  expect(range).toContain('step="15"');
});

test.each([
  [1, ['1 hour']], [5, ['1 hour', '2 hours', '4 hours', '5 hours']],
  [24, ['1 hour', '2 hours', '4 hours', '8 hours', '24 hours']],
] as const)('staff quick picks respect the %i-hour maximum and include its endpoint', async (hourlyMaxHours, expected) => {
  dialogState.value = true;
  const html = await new Response(await renderToReadableStream(createElement(NewPermit, {
    settings: { ...settings, hourlyMaxHours }, serverNow: 0,
  }))).text();
  const durations = Array.from(html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g), match => match[1].replace(/<[^>]*>/g, '').trim())
    .filter(label => /^\d+ hours?$/.test(label));
  expect(durations).toEqual(expected);
});
