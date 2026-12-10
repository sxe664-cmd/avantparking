import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { query } from "@/lib/db";
import { createAuthClient } from "@/lib/supabase/server";
import type { Staff } from "../types";

export async function findStaff(userId: string): Promise<Staff | undefined> {
  const [staff] = await query<Staff>(
    'select user_id as "userId", email from staff where user_id = $1',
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
