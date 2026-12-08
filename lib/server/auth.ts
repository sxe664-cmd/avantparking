import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { query } from "@/lib/db";
import { createAuthClient } from "@/lib/supabase/server";
import type { Staff } from "../types";

export const requireStaff = cache(async (): Promise<Staff> => {
  const client = await createAuthClient();
  if (!client) redirect("/staff/login");
  const { data: { user }, error } = await client.auth.getUser();
  if (error && (!error.status || error.status >= 500)) throw error;
  if (error || !user) redirect("/staff/login");

  const [staff] = await query<Staff>(
    'select user_id as "userId", email from staff where user_id = $1',
    [user.id],
  );
  if (!staff) redirect("/staff/login?reason=unauthorized");
  return staff;
});
