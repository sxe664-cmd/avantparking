"use server";

import { revalidatePath } from "next/cache";
import { requireStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { updateSettings } from "@/lib/server/settings";
import type { ActionResult } from "@/lib/types";
import { parseSettingsForm } from "./form-data";

export async function saveSettings(form: FormData): Promise<ActionResult> {
  const { userId } = await requireStaff();
  const parsed = parseSettingsForm(form);
  if (!parsed.success) {
    return { ok: false, error: "Check the highlighted fields and try again.", fieldErrors: parsed.fieldErrors };
  }

  try {
    await updateSettings(parsed.data, userId);
  } catch (error) {
    if (error instanceof AppError) return { ok: false, error: error.message };
    console.error("Could not save parking settings", error);
    return { ok: false, error: "Settings could not be saved. Try again." };
  }

  revalidatePath("/staff", "layout");
  revalidatePath("/");
  return { ok: true };
}
