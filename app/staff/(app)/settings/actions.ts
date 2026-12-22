"use server";
import { reportIncident } from "@/lib/server/incidents";

import { revalidatePath } from "next/cache";
import { passwordUpdateError, requireStaff, withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { removeStaff, restoreStaff } from "@/lib/server/staff";
import { updateSettings } from "@/lib/server/settings";
import type { ActionResult } from "@/lib/types";
import { createAuthClient } from "@/lib/supabase/server";
import { newPassword } from "@/lib/validation";
import { parseSettingsForm } from "./form-data";

export async function changePassword(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const staff = await requireStaff();
  const current = form.get("currentPassword");
  if (typeof current !== "string" || !current) return { ok: false, error: "Enter your current password." };
  const parsed = newPassword.safeParse({
    password: form.get("password"),
    confirmPassword: form.get("confirmPassword"),
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  const client = await createAuthClient(true);
  const unavailable = { ok: false, error: "Password changes are temporarily unavailable. Try again shortly." } as const;
  if (!client) return unavailable;
  const { data, error } = await client.auth.signInWithPassword({ email: staff.email, password: current });
  if (error?.code === "invalid_credentials") return { ok: false, error: "Your current password is not correct." };
  if (error) return unavailable;
  if (data.user?.id !== staff.userId) {
    await client.auth.signOut({ scope: "local" });
    return unavailable;
  }

  const { error: updateError } = await client.auth.updateUser({ password: parsed.data.password });
  return updateError ? { ok: false, error: passwordUpdateError(updateError.code) } : { ok: true };
}

export async function saveSettings(form: FormData): Promise<ActionResult> {
  return withStaff(async ({ userId }): Promise<ActionResult> => {
    const parsed = parseSettingsForm(form);
    if (!parsed.success) {
      return { ok: false, error: "Check the highlighted fields and try again.", fieldErrors: parsed.fieldErrors };
    }

    try {
      await updateSettings(parsed.data, userId);
    } catch (error) {
      if (error instanceof AppError) return { ok: false, error: error.message };
      reportIncident({ kind: "settings_save_failed", error });
      return { ok: false, error: "Settings could not be saved. Try again." };
    }

    revalidatePath("/staff", "layout");
    revalidatePath("/");
    return { ok: true };
  });
}

export async function removeStaffMember(userId: string): Promise<ActionResult> {
  return withStaff(async (staff) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return { ok: false, error: "Choose a staff member." };
    try {
      await removeStaff(userId, staff.userId);
      revalidatePath("/staff/settings");
      return { ok: true };
    } catch (error) {
      if (error instanceof AppError) return { ok: false, error: error.message };
      reportIncident({ kind: "staff_mutation_failed", error });
      return { ok: false, error: "This person could not be removed. Try again." };
    }
  });
}

export async function restoreStaffMember(userId: string): Promise<ActionResult> {
  return withStaff(async staff => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return { ok: false, error: "Choose a staff member." };
    try {
      await restoreStaff(userId, staff.userId);
      revalidatePath("/staff/settings");
      return { ok: true };
    } catch (error) {
      if (error instanceof AppError) return { ok: false, error: error.message };
      reportIncident({ kind: "staff_mutation_failed", error });
      return { ok: false, error: "Access could not be restored. Try again." };
    }
  });
}
