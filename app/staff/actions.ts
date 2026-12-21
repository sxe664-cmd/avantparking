"use server";
import { query } from "@/lib/db";
import { requireCheckoutCharges } from "@/lib/server/checkout";
import { getMailAccount } from "@/lib/server/mail-account";
import { sendPayLinkEmail } from "@/lib/server/email";
import { reportIncident } from "@/lib/server/incidents";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { withStaff } from "@/lib/server/auth";
import { AppError } from "@/lib/server/errors";
import { cancelPermit, createStaffPermit, refundOrder, staffExtend, updateVehicle } from "@/lib/server/staff";
import type { ActionResult } from "@/lib/types";
import { cancelSchema, refundSchema, staffCreateSchema, staffExtendSchema, vehicleUpdateSchema } from "@/lib/validation";

const uuid = z.uuid();
const payLinkSchema = z.object({
  plate: staffCreateSchema.shape.plate,
  email: staffCreateSchema.shape.email,
});

export async function sendPayLink(input: unknown): Promise<ActionResult<void>> {
  return withStaff(async ({ userId }) => mutate(payLinkSchema, input, async (value) => {
    try { await requireCheckoutCharges(); }
    catch (error) {
      if (error instanceof AppError && error.code === "payments_not_configured") {
        throw new AppError(error.code, "This lot is not taking payments yet. Finish Stripe setup in Settings first.");
      }
      throw error;
    }
    if (!(await getMailAccount())?.hasPassword) {
      throw new AppError("mail_not_configured", "Guest emails are off. Connect Brevo in Settings first.");
    }
    // Reserve before SMTP so concurrent sends and lost delivery responses cannot bypass the limit.
    const actor = uuid.parse(userId);
    try {
      await query(`DO $pay_link$ BEGIN
        PERFORM 1 FROM properties WHERE id=current_property_id() FOR UPDATE;
        IF (SELECT count(*) FROM audit_events WHERE action='pay_link_sent'
          AND created_at > clock_timestamp() - interval '1 hour') >= 30 THEN
          RAISE EXCEPTION 'pay_link_rate_limited';
        END IF;
        INSERT INTO audit_events(permit_id,actor,action,details,created_at)
          VALUES(NULL,'${actor}','pay_link_sent','{}'::jsonb,clock_timestamp());
      END $pay_link$`);
    } catch (error) {
      if (error instanceof Error && error.message === "pay_link_rate_limited") {
        throw new AppError("invalid_input", "This property sent 30 pay links in the last hour. Try again later.");
      }
      throw error;
    }
    await sendPayLinkEmail(value);
  }));
}

async function mutate<T, Data>(
  schema: z.ZodType<T>,
  input: unknown,
  save: (value: T) => Promise<Data>,
  permitId?: string,
): Promise<ActionResult<Data>> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(Object.entries(z.flattenError(parsed.error).fieldErrors)
      .filter((entry): entry is [string, string[]] => Array.isArray(entry[1])));
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Check the form and try again.",
      fieldErrors,
    };
  }
  let data: Data;
  try {
    data = await save(parsed.data);
  } catch (error) {
    revalidatePath("/staff");
    if (error instanceof AppError) return { ok: false, error: error.message };
    reportIncident({ kind: "staff_mutation_failed", error, permitId });
    return { ok: false, error: "The change could not be completed. Refresh before trying again." };
  }
  revalidatePath("/staff");
  return { ok: true, data };
}

export async function createPermit(input: unknown): Promise<ActionResult<{ endsAt: string }>> {
  return withStaff(async ({ userId }) => {
    return mutate(staffCreateSchema, input, async (value) => {
      const permit = await createStaffPermit(value, userId);
      return { endsAt: permit.endsAt };
    });
  });
}

export async function correctVehicle(id: unknown, input: unknown): Promise<ActionResult<void>> {
  return withStaff(async ({ userId }) => {
    const permit = uuid.safeParse(id);
    if (!permit.success) return { ok: false, error: "Invalid permit." };
    return mutate(vehicleUpdateSchema, input, (value) => updateVehicle(permit.data, value, userId), permit.data);
  });
}

export async function extendPermit(id: unknown, input: unknown): Promise<ActionResult<void>> {
  return withStaff(async ({ userId }) => {
    const permit = uuid.safeParse(id);
    if (!permit.success) return { ok: false, error: "Invalid permit." };
    return mutate(staffExtendSchema, input, (value) => staffExtend(permit.data, value, userId));
  });
}

export async function cancelStaffPermit(id: unknown, input: unknown): Promise<ActionResult<void>> {
  return withStaff(async ({ userId }) => {
    const permit = uuid.safeParse(id);
    if (!permit.success) return { ok: false, error: "Invalid permit." };
    return mutate(cancelSchema, input, (value) => cancelPermit(permit.data, value.reason, userId));
  });
}

export async function refundPayment(id: unknown, input: unknown): Promise<ActionResult<void>> {
  return withStaff(async ({ userId }) => {
    const order = uuid.safeParse(id);
    if (!order.success) return { ok: false, error: "Invalid payment." };
    return mutate(refundSchema, input, async (value) => {
      const refund = await refundOrder(order.data, value.amountCents, value.reason, userId);
      if (refund.status === "failed") throw new AppError("refund_failed", "The refund failed. Review the refund history before retrying.");
    });
  });
}
