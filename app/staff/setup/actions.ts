"use server";

import { AppError } from "@/lib/server/errors";
import { joinStaffProperty } from "@/lib/server/staff";
import { sendAccountEmail } from "@/lib/server/mail-account";
import { cookies } from "next/headers";
import { previousSetupStep, setupStep } from "./steps";
import { withStaff } from "@/lib/server/auth";
import { getStripeAccount } from "@/lib/server/stripe-account";
import { savePaymentAccount } from "../(app)/settings/payment-actions";
import { saveEmailAccount } from "../(app)/settings/mail-actions";
import { redirect } from "next/navigation";
import { query, withProperty } from "@/lib/db";
import { findStaff, hasParkingSettings, requireVerifiedStaffUser, setupProperty } from "@/lib/server/auth";
import { reportIncident } from "@/lib/server/incidents";
import { dollarCents, wholeNumber } from "../(app)/settings/form-data";

export async function joinProperty(_previous: string, form: FormData): Promise<string> {
  const user = await requireVerifiedStaffUser();
  if (await findStaff(user.id)) redirect("/staff/setup");
  const propertyId = Number(form.get("propertyId"));
  if (!Number.isSafeInteger(propertyId) || propertyId < 1) return "Pick a property to continue.";
  const property = await setupProperty(propertyId);
  if (!property) return "Pick a property to continue.";
  const metadataName = user.user_metadata?.name;
  const name = typeof metadataName === "string" ? metadataName.trim().slice(0, 160) || null : null;
  try {
    const joined = await withProperty(property.id, () => joinStaffProperty({ userId: user.id, email: user.email, name }));
    await withProperty(property.id, async () => {
      try {
        if (!joined.length || !await hasParkingSettings(property.id)) return;
        const staff = await query<{ email: string }>("SELECT email FROM staff WHERE removed_at IS NULL AND lower(email) <> lower($1)", [user.email]);
        await Promise.allSettled(staff.map(member => sendAccountEmail({
          to: member.email, subject: `${name || user.email} joined ${property.name}`,
          text: `${name || user.email} (${user.email}) joined ${property.name}.`,
        })));
      } catch (error) { reportIncident({ kind: "mail_delivery_failed", error }); }
    });
  } catch (error) {
    if (error instanceof AppError) return error.message;
    reportIncident({ kind: "staff_mutation_failed", error });
    return "You could not join this property. Try again.";
  }
  redirect("/staff/setup");
}

export async function saveLot(_previous: string, form: FormData): Promise<string> {
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  if (!staff) redirect("/staff/setup");
  if (await hasParkingSettings(staff.propertyId)) redirect(setupStep("payments").href);
  const read = (field: string) => {
    const value = form.get(field);
    return typeof value === "string" ? value.trim() : "";
  };
  const lotName = read("lotName") || "Public lot";
  if (lotName.length > 160) return "Use 160 characters or fewer for the lot name.";
  const capacity = wholeNumber(read("capacity"));
  const hourly = dollarCents(read("hourlyRateCents"));
  const nightly = dollarCents(read("nightlyRateCents"));
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 2_147_483_647) {
    return "Enter the number of spaces, 1 or more.";
  }
  if (!Number.isInteger(hourly) || hourly < 50 || hourly > 100_000) return "Enter an hourly rate from $0.50 to $1,000.";
  if (!Number.isInteger(nightly) || nightly < 50 || nightly > 100_000) return "Enter a nightly rate from $0.50 to $1,000.";

  try {
    await withProperty(staff.propertyId, () => query(
      `WITH lot AS (INSERT INTO settings (id, property_id, capacity, hourly_rate_cents, nightly_rate_cents, timezone, lot_name)
       SELECT id, id, $1, $2, $3, timezone, $4 FROM properties WHERE id=current_property_id()
       ON CONFLICT (property_id) DO NOTHING RETURNING property_id)
       INSERT INTO audit_events(permit_id,actor,action,details)
       SELECT NULL,$5,'settings_saved','{}'::jsonb FROM lot`,
      [capacity, hourly, nightly, lotName, user.id],
    ));
  } catch (error) {
    reportIncident({ kind: "settings_save_failed", error });
    return "Parking settings could not be saved. Try again.";
  }
  (await cookies()).set(`setup-progress-${user.id}-${staff.propertyId}`, "payments", { path: "/staff", httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 2592000 });
  redirect(setupStep("payments").href);
}

export async function saveLotDraft(form: FormData): Promise<void> {
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  if (!staff) redirect("/staff/setup");
  const fields = ["lotName", "capacity", "hourlyRateCents", "nightlyRateCents"] as const;
  const draft = Object.fromEntries(fields.map(field => [field, String(form.get(field) ?? "").slice(0, 160)]));
  (await cookies()).set(`setup-lot-${user.id}-${staff.propertyId}`, encodeURIComponent(JSON.stringify(draft)), {
    sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/staff/setup", maxAge: 60 * 60 * 24 * 30,
  });
  redirect(previousSetupStep("lot").href);
}

async function advanceSetup(from: "payments" | "email", to: "email" | "sign") {
  await withStaff(async staff => {
    const jar = await cookies();
    const key = `setup-progress-${staff.userId}-${staff.propertyId}`;
    if (jar.get(key)?.value === from) jar.set(key, to, { path: "/staff", httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 2592000 });
  });
}

export async function saveSetupPayments(_previous: string, form: FormData): Promise<string> {
  const result = await savePaymentAccount(form);
  if (!result.ok) return result.error.startsWith("Stripe did not accept")
    ? "Stripe did not accept that key. Copy it again from Stripe." : result.error;
  if (!result.data?.chargesEnabled) return "Stripe needs a few more details on this account. Finish them in Stripe.";
  await advanceSetup("payments", "email");
  redirect(setupStep("email").href);
}

export async function saveSetupEmail(_previous: string, form: FormData): Promise<string> {
  const result = await saveEmailAccount(form);
  if (!result.ok) return result.error;
  if (result.testError) return result.testError;
  await advanceSetup("email", "sign");
  redirect(setupStep("sign").href);
}

export async function completeSetup(): Promise<void> {
  await withStaff(async staff => {
    (await cookies()).set(`setup-progress-${staff.userId}-${staff.propertyId}`, "", { path: "/staff", maxAge: 0 });
  });
}

export async function finishSetup(): Promise<void> {
  await completeSetup();
  redirect("/staff");
}

export async function setupPaymentsReady(): Promise<boolean> {
  return withStaff(async () => !!(await getStripeAccount())?.chargesEnabled);
}
