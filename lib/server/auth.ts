import "server-only";
import { setupDestination } from "@/app/staff/setup/state";
import { redirect } from "next/navigation";
import { cache } from "react";
import { query, unscopedQuery, withProperty } from "@/lib/db";
import { createAuthClient } from "@/lib/supabase/server";
import type { Staff } from "../types";
import { staffEmailAllow, staffEmailDomain } from "./staff-email-domain";

// The staff row says which property a signed-in person works for; nothing from the browser does.
export async function findStaff(userId: string): Promise<Staff | undefined> {
  const [staff] = await unscopedQuery<Staff>(
    'select user_id as "userId", email, property_id as "propertyId" from staff where user_id = $1 AND removed_at IS NULL',
    [userId],
  );
  return staff;
}

export function passwordUpdateError(code: string | undefined): string {
  if (code === "weak_password") return "Choose a stronger password.";
  if (code === "same_password") return "Choose a password different from your current password.";
  return "Your password could not be updated. Try again.";
}

export function workEmailError(email: string): string | null {
  const domain = staffEmailDomain(process.env.STAFF_EMAIL_DOMAIN);
  const address = email.toLowerCase();
  return domain && !address.endsWith(`@${domain}`) && !staffEmailAllow(process.env.STAFF_EMAIL_ALLOW).includes(address)
    ? `Use your @${domain} work email.`
    : null;
}

export function isVerifiedWorkUser<T extends { email?: string; email_confirmed_at?: string }>(
  user: T | null,
): user is T & { email: string } {
  return Boolean(user?.email && user.email.indexOf("@") > 0 && user.email_confirmed_at && !workEmailError(user.email));
}

export async function requireVerifiedStaffUser() {
  const client = await createAuthClient();
  if (!client) redirect("/staff/login");
  const { data: { user }, error } = await client.auth.getUser();
  if (error && (!error.status || error.status >= 500)) throw error;
  if (error || !user) redirect("/staff/login");
  if (!isVerifiedWorkUser(user)) redirect("/staff/login?reason=unauthorized");
  return user;
}

export interface SetupProperty {
  id: number;
  name: string;
  slug: string;
  timezone: string;
  hasLogo: boolean;
}

export async function listSetupProperties(): Promise<SetupProperty[]> {
  return unscopedQuery<SetupProperty>("SELECT id, name, slug, timezone, logo IS NOT NULL AS has_logo FROM properties ORDER BY name, id");
}

export async function setupProperty(id: number): Promise<SetupProperty | undefined> {
  const [property] = await unscopedQuery<SetupProperty>("SELECT id, name, slug, timezone, logo IS NOT NULL AS has_logo FROM properties WHERE id=$1", [id]);
  return property;
}

export async function hasParkingSettings(propertyId: number): Promise<boolean> {
  return withProperty(propertyId, async () =>
    (await query<{ id: number }>("SELECT id FROM settings WHERE property_id=current_property_id()")).length > 0,
  );
}

export const requireStaff = cache(async (allowSetup = false): Promise<Staff> => {
  const user = await requireVerifiedStaffUser();
  const staff = await findStaff(user.id);
  const destination = await setupDestination(staff?.propertyId);
  if (!staff || destination === "/staff/setup" || (!allowSetup && destination !== "/staff")) redirect(destination);
  return { ...staff, email: user.email };
});

/** Signs in the staff member and runs fn with every query limited to their property. */
export async function withStaff<T>(fn: (staff: Staff) => Promise<T>): Promise<T> {
  const staff = await requireStaff(true);
  return withProperty(staff.propertyId, () => fn(staff));
}
