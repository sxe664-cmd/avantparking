"use server";

import { sendAccountEmail } from "@/lib/server/mail-account";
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
    const joined = await withProperty(property.id, () => query(
      "INSERT INTO staff (user_id, email, name, property_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id) DO NOTHING RETURNING user_id",
      [user.id, user.email, name, property.id],
    ));
    await withProperty(property.id, async () => {
      try {
        if (!joined.length || !await hasParkingSettings(property.id)) return;
        const staff = await query<{ email: string }>("SELECT email FROM staff WHERE lower(email) <> lower($1)", [user.email]);
        await Promise.allSettled(staff.map(member => sendAccountEmail({
          to: member.email, subject: `${name || user.email} joined ${property.name}`,
          text: `${name || user.email} (${user.email}) joined ${property.name}.`,
        })));
      } catch (error) { reportIncident({ kind: "mail_delivery_failed", error }); }
    });
  } catch (error) {
    reportIncident({ kind: "staff_mutation_failed", error });
    return "You could not join this property. Try again.";
  }
  redirect("/staff/setup");
}

export async function saveLot(_previous: string, form: FormData): Promise<string> {
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  if (!staff) redirect("/staff/setup");
  if (await hasParkingSettings(staff.propertyId)) redirect("/staff");
  const read = (field: string) => {
    const value = form.get(field);
    return typeof value === "string" ? value.trim() : "";
  };
  const capacity = wholeNumber(read("capacity"));
  const hourly = dollarCents(read("hourlyRateCents"));
  const nightly = dollarCents(read("nightlyRateCents"));
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 2_147_483_647) {
    return "Enter the capacity as a non-negative whole number.";
  }
  if (!Number.isInteger(hourly) || hourly < 50 || hourly > 100_000) return "Enter an hourly rate from $0.50 to $1,000.";
  if (!Number.isInteger(nightly) || nightly < 50 || nightly > 100_000) return "Enter a nightly rate from $0.50 to $1,000.";

  try {
    await withProperty(staff.propertyId, () => query(
      `INSERT INTO settings (id, property_id, capacity, hourly_rate_cents, nightly_rate_cents, timezone)
       SELECT id, id, $1, $2, $3, timezone FROM properties WHERE id=current_property_id()
       ON CONFLICT (property_id) DO NOTHING`,
      [capacity, hourly, nightly],
    ));
  } catch (error) {
    reportIncident({ kind: "settings_save_failed", error });
    return "Parking settings could not be saved. Try again.";
  }
  redirect("/staff");
}
