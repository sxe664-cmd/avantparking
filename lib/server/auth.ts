import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { unscopedQuery, withProperty } from "@/lib/db";
import { createAuthClient } from "@/lib/supabase/server";
import type { Staff } from "../types";

// The staff row says which property a signed-in person works for; nothing from the browser does.
export async function findStaff(userId: string): Promise<Staff | undefined> {
  const [staff] = await unscopedQuery<Staff>(
    'select user_id as "userId", email, property_id as "propertyId" from staff where user_id = $1',
    [userId],
  );
  return staff;
}

export function passwordUpdateError(code: string | undefined): string {
  if (code === "weak_password") return "Choose a stronger password.";
  if (code === "same_password") return "Choose a password different from your current password.";
  return "Your password could not be updated. Try again.";
}

export const requireStaff = cache(async (): Promise<Staff> => {
  const client = await createAuthClient();
  if (!client) redirect("/staff/login");
  const { data: { user }, error } = await client.auth.getUser();
  if (error && (!error.status || error.status >= 500)) throw error;
  if (error || !user) redirect("/staff/login");

  const staff = await findStaff(user.id);
  if (!staff) redirect("/staff/login?reason=unauthorized");
  return staff;
});

/** Signs in the staff member and runs fn with every query limited to their property. */
export async function withStaff<T>(fn: (staff: Staff) => Promise<T>): Promise<T> {
  const staff = await requireStaff();
  return withProperty(staff.propertyId, () => fn(staff));
}
