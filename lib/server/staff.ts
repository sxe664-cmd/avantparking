import "server-only";
import { reportIncident } from "@/lib/server/incidents";
import { quote } from "../pricing";
import { transaction } from "../sqlite";
import type { AuditEvent, Dashboard, Notification, Order, PaymentRecord, Permit, PermitDetail, PermitListFilters, PermitListItem, Refund, StaffCreateInput, StaffExtendInput, VehicleUpdateInput } from "../types";
import { cancelSchema, refundSchema, staffCreateSchema, staffExtendSchema, vehicleUpdateSchema } from "../validation";
import { AppError } from "./errors";
import { PERMIT_COLUMNS } from "./permit-columns";
import * as refundRecords from "./refund-records";
import { submitStripeRefund } from "./refunds";
import { getSettings } from "./settings";
import * as staffRecords from "./staff-records";
import { getStripe } from "./stripe";

const errors: Record<string, string> = { capacity_full: "Parking is full.", not_found: "Record not found.", not_extendable: "Permit cannot be extended.", stale_quote: "Permit changed; refresh and retry.", over_refund: "Refund exceeds remaining payment.", settlement_mismatch: "Payment details do not match." };

function mapStaffError(error: unknown): never {
  if (error instanceof AppError && error.message === error.code && Object.hasOwn(errors, error.code)) {
    throw new AppError(error.code, errors[error.code]);
  }
  const code = (error as { code?: string }).code;
  if (code === "SQLITE_CONSTRAINT_CHECK") throw new AppError("invalid_input", "Invalid input.");
  if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    throw new AppError("conflict", "Record already exists.");
  }
  if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") throw new AppError("not_found", "Related record not found.");
  throw error;
}

export async function getDashboard(): Promise<Dashboard> {
  return transaction(staffRecords.dashboard);
}

export async function listPermits(filters: PermitListFilters = {}): Promise<PermitListItem[]> {
  return transaction(tx => staffRecords.listPermits(tx, filters));
}

export async function getPermitDetail(id: string): Promise<PermitDetail | null> {
  return transaction(tx => {
    const [permit] = tx.query<Permit>(`SELECT ${PERMIT_COLUMNS} FROM permits WHERE id=$1`, [id]);
    if (!permit) return null;
    const orders = tx.query<Order>("SELECT * FROM orders WHERE permit_id=$1 ORDER BY created_at DESC,id", [id]);
    const refunds = tx.query<Refund>("SELECT r.* FROM refunds r JOIN orders o ON o.id=r.order_id WHERE o.permit_id=$1 ORDER BY r.created_at DESC,r.id", [id]);
    const audit = tx.query<AuditEvent>("SELECT id,permit_id,actor,action,created_at,details FROM audit_events WHERE permit_id=$1 ORDER BY created_at DESC,id", [id]);
    const notifications = tx.query<Notification>("SELECT * FROM notifications WHERE permit_id=$1 ORDER BY created_at DESC,id", [id]);
    return { ...permit, orders, refunds, audit, notifications };
  });
}

export async function createStaffPermit(input: StaffCreateInput, staffId: string): Promise<Permit> {
  const v = staffCreateSchema.parse(input);
  let priced: ReturnType<typeof quote>;
  try { priced = quote(await getSettings(), v.mode, v.quantity, new Date()); }
  catch (e) { if (e instanceof RangeError) throw new AppError("invalid_input", e.message); throw e; }
  try {
    return transaction(tx => {
      const id = staffRecords.createStaffPermit(tx, {
        ...v, make: v.make ?? "", unitRateCents: priced.unitRateCents,
        startsAt: priced.startsAt, endsAt: priced.endsAt, staffId,
      });
      return tx.query<Permit>(`SELECT ${PERMIT_COLUMNS} FROM permits WHERE id=$1`, [id])[0];
    });
  } catch (error) { mapStaffError(error); }
}

export async function updateVehicle(id: string, input: VehicleUpdateInput, staffId: string): Promise<void> {
  const v = vehicleUpdateSchema.parse(input);
  try {
    transaction(tx => staffRecords.updateVehicle(tx, { ...v, permitId: id, make: v.make ?? "", staffId }));
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") throw new AppError("not_found", "Permit not found.");
    mapStaffError(error);
  }
}

export async function staffExtend(id: string, input: StaffExtendInput, staffId: string): Promise<void> {
  const v = staffExtendSchema.parse(input);
  try {
    transaction(tx => staffRecords.extendStaffPermit(tx, {
      ...v, permitId: id, staffId,
      newEndsAt: new Date(v.newEndsAt).toISOString(), expectedEndsAt: new Date(v.expectedEndsAt).toISOString(),
    }));
  } catch (error) { mapStaffError(error); }
}

export async function cancelPermit(id: string, reason: string, staffId: string): Promise<void> {
  const v = cancelSchema.parse({ reason });
  let sessionIds: string[];
  try {
    sessionIds = transaction(tx => staffRecords.cancelPermit(tx, { permitId: id, reason: v.reason, staffId }));
  } catch (error) { mapStaffError(error); }
  if (!sessionIds.length) return;
  try {
    const stripe = await getStripe();
    await Promise.all(sessionIds.map(stripeSessionId => stripe.checkout.sessions.expire(stripeSessionId)
      .catch(error => reportIncident({ kind: "checkout_expiry_failed", error, stripeSessionId, permitId: id }))));
  } catch (error) {
    // Cancellation stays committed; late payments still go through automatic refunds.
    reportIncident({ kind: "checkout_expiry_failed", error });
  }
}

export async function refundOrder(orderId: string, amountCents: number, reason: string, staffId: string): Promise<Refund> {
  const v = refundSchema.parse({ amountCents, reason });
  const [order] = transaction(tx => tx.query<Order>("SELECT * FROM orders WHERE id=$1", [orderId]));
  if (!order) throw new AppError("not_found", "Order not found.");
  const stripe = order.method === "stripe" ? (await getStripe()) : null;
  if (stripe && !order.stripePaymentIntentId) throw new AppError("payment_unavailable", "Payment reference missing.");
  let refundId: string;
  try {
    refundId = transaction(tx => {
      const id = refundRecords.requestRefund(tx, { ...v, orderId, staffId });
      if (!stripe) refundRecords.finishRefund(tx, { refundId: id, status: "succeeded", stripeRefundId: null });
      return id;
    });
  } catch (error) { mapStaffError(error); }
  if (stripe) {
    try {
      await submitStripeRefund(stripe, { id: refundId, amountCents: v.amountCents, staffId }, order.stripePaymentIntentId!);
    } catch {
      throw new AppError("refund_pending", "Refund could not be confirmed. Check its status before retrying.");
    }
  }
  return transaction(tx => tx.query<Refund>("SELECT * FROM refunds WHERE id=$1", [refundId])[0]);
}

export async function listPayments(): Promise<PaymentRecord[]> {
  return transaction(tx => tx.query<PaymentRecord>(`SELECT o.*,p.code AS permit_code,p.plate,
    (SELECT coalesce(sum(r.amount_cents),0) FROM refunds r WHERE r.order_id=o.id AND r.status='succeeded') AS refunded_cents
    FROM orders o JOIN permits p ON p.id=o.permit_id ORDER BY o.created_at DESC,o.id`));
}
