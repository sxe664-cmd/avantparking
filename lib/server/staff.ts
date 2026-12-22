import "server-only";
import { reportIncident } from "@/lib/server/incidents";
import { query } from "../db";
import { quote } from "../pricing";
import type { AuditEvent, Dashboard, Notification, Order, PaymentRecord, Permit, PermitDetail, PermitListFilters, PermitListItem, Refund, StaffCreateInput, StaffExtendInput, VehicleUpdateInput } from "../types";
import { cancelSchema, normalizePlate, refundSchema, staffCreateSchema, staffExtendSchema, vehicleUpdateSchema } from "../validation";
import { AppError } from "./errors";
import { PERMIT_COLUMNS } from "./permit-columns";
import { submitStripeRefund } from "./refunds";
import { getSettings } from "./settings";
import { getStripe } from "./stripe";

const errors: Record<string, string> = { last_staff: "A property needs at least one staff member.", self_removal: "You cannot remove yourself.", staff_access_denied: "Your staff access has changed. Sign in again.", capacity_full: "Parking is full.", not_found: "Record not found.", not_extendable: "Permit cannot be extended.", stale_quote: "Permit changed; refresh and retry.", over_refund: "Refund exceeds remaining payment.", settlement_mismatch: "Payment details do not match." };
async function db<T>(text: string, params: unknown[] = []): Promise<T[]> {
  try { return await query<T>(text, params); }
  catch (error) {
    if (error instanceof Error && Object.hasOwn(errors,error.message)) throw new AppError(error.message, errors[error.message]);
    const code = (error as { code?: string }).code;
    if (["22P02","23514","22003"].includes(code ?? "")) throw new AppError("invalid_input", "Invalid input.");
    if (code === "23505") throw new AppError("conflict", "Record already exists.");
    if (code === "23503") throw new AppError("not_found", "Related record not found.");
    throw error;
  }
}
export async function getDashboard(): Promise<Dashboard> {
  const [row] = await db<Dashboard>(`WITH occupancy AS (
    SELECT p.*, p.status='active' AND p.ends_at>now() AS active,
      EXISTS (SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending'
        AND o.hold_expires_at>now() AND (p.status='pending' OR o.kind='extension')) AS held FROM permits p
    ) SELECT s.capacity,
    (SELECT count(*)::int FROM occupancy WHERE active) AS active_count,
    (SELECT count(*)::int FROM occupancy WHERE held AND NOT active) AS held,
    greatest(0,s.capacity-(SELECT count(*)::int FROM occupancy WHERE active OR held)) AS available,
    (SELECT count(*)::int FROM permits WHERE status='active' AND ends_at>now() AND ends_at<=now()+interval '60 minutes') AS expiring_soon,
    ((SELECT coalesce(sum(amount_cents),0) FROM orders WHERE status='paid' AND (paid_at AT TIME ZONE s.timezone)::date=(now() AT TIME ZONE s.timezone)::date)
    -(SELECT coalesce(sum(r.amount_cents),0) FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.status='succeeded' AND o.status='paid' AND (r.created_at AT TIME ZONE s.timezone)::date=(now() AT TIME ZONE s.timezone)::date))::int AS revenue_today_cents FROM settings s WHERE s.property_id=current_property_id()`);
  return row;
}
export async function listPermits(filters: PermitListFilters = {}): Promise<PermitListItem[]> {
  const escape = (value: string) => value.replace(/[\\%_]/g, "\\$&");
  const q = filters.q?.trim() ?? "";
  return db<PermitListItem>(`SELECT ${PERMIT_COLUMNS}, (SELECT coalesce(sum(greatest(o.amount_cents - (SELECT coalesce(sum(r.amount_cents),0)
      FROM refunds r WHERE r.order_id=o.id AND r.status<>'failed'),0)),0)::int FROM orders o WHERE o.permit_id=p.id AND o.status IN ('paid','refund_due')) AS refundable_cents
    FROM permits p WHERE
    ($1='' OR ($2<>'%%' AND plate ILIKE $2 ESCAPE '\\') OR email ILIKE $3 ESCAPE '\\' OR code ILIKE $3 ESCAPE '\\')
    AND ($4='all' OR ($4='now' AND status='active' AND ends_at>now()-interval '24 hours'
      AND (ends_at>now() OR NOT EXISTS (SELECT 1 FROM permits current WHERE current.plate=p.plate AND current.status='active' AND current.ends_at>now()))) OR ($4='expired' AND status='active' AND ends_at<=now()) OR ($4='active' AND status='active' AND ends_at>now()) OR ($4 NOT IN ('expired','active','now') AND status=$4))
    ORDER BY CASE WHEN $4 IN ('now','active') THEN ends_at END ASC,
      CASE WHEN $4 NOT IN ('now','active') THEN created_at END DESC,id`, [q, `%${escape(normalizePlate(q))}%`, `%${escape(q)}%`, filters.status ?? (q ? "all" : "now")]);
}
export async function getPermitDetail(id: string): Promise<PermitDetail | null> {
  const [permit] = await db<Permit>(`SELECT ${PERMIT_COLUMNS} FROM permits WHERE id=$1`, [id]);
  if (!permit) return null;
  const [orders, refunds, audit, notifications] = await Promise.all([
    db<Order>("SELECT * FROM orders WHERE permit_id=$1 ORDER BY created_at DESC,id", [id]),
    db<Refund>("SELECT r.* FROM refunds r JOIN orders o ON o.id=r.order_id WHERE o.permit_id=$1 ORDER BY r.created_at DESC,r.id", [id]),
    // Vehicle corrections recorded before color was dropped still hold it.
    db<AuditEvent>(`SELECT id,permit_id,actor,action,created_at,details #- '{before,color}' #- '{after,color}' AS details
      FROM audit_events WHERE permit_id=$1 ORDER BY created_at DESC,id`, [id]),
    db<Notification>("SELECT * FROM notifications WHERE permit_id=$1 ORDER BY created_at DESC,id", [id]),
  ]);
  return { ...permit, orders, refunds, audit, notifications };
}
export async function createStaffPermit(input: StaffCreateInput, staffId: string): Promise<Permit> {
  const v = staffCreateSchema.parse(input);
  let priced;
  try { priced = quote(await getSettings(), v.mode, v.quantity, new Date()); }
  catch (e) { if (e instanceof RangeError) throw new AppError("invalid_input", e.message); throw e; }
  const [created] = await db<{ id: string }>("SELECT create_staff_permit(NULL,$1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id",
    [v.plate,v.make ?? "",v.email,v.mode,v.source,v.quantity,priced.unitRateCents,priced.startsAt,priced.endsAt,v.amountCents,staffId]);
  const [permit] = await db<Permit>(`SELECT ${PERMIT_COLUMNS} FROM permits WHERE id=$1`, [created.id]);
  return permit;
}
export async function updateVehicle(id: string, input: VehicleUpdateInput, staffId: string): Promise<void> {
  const v = vehicleUpdateSchema.parse(input);
  const rows = await db<{ id: string }>(`WITH before AS MATERIALIZED (SELECT * FROM permits WHERE id=$1 FOR UPDATE),
    changed AS (UPDATE permits p SET plate=$2,make=$3 FROM before b WHERE p.id=b.id RETURNING p.*),
    audit AS (INSERT INTO audit_events(permit_id,actor,action,details)
      SELECT c.id,$4,'vehicle_update',jsonb_build_object('before',jsonb_build_object('plate',b.plate,'make',b.make),
      'after',jsonb_build_object('plate',c.plate,'make',c.make)) FROM changed c JOIN before b ON b.id=c.id RETURNING id)
    SELECT id FROM changed`, [id,v.plate,v.make ?? "",staffId]);
  if (!rows.length) throw new AppError("not_found", "Permit not found.");
}
export async function staffExtend(id: string, input: StaffExtendInput, staffId: string): Promise<void> {
  const v = staffExtendSchema.parse(input);
  await db("SELECT staff_extend($1,$2,$3,$4,$5,$6)", [id,v.newEndsAt,v.expectedEndsAt,v.amountCents,staffId,v.note]);
}
export async function cancelPermit(id: string, reason: string, staffId: string): Promise<void> {
  const v = cancelSchema.parse({ reason });
  await db("SELECT cancel_permit($1,$2,$3)", [id,v.reason,staffId]);
  const orders = await db<Pick<Order, "stripeSessionId">>(
    "SELECT stripe_session_id FROM orders WHERE permit_id=$1 AND status='void' AND stripe_session_id IS NOT NULL", [id]);
  if (!orders.length) return;
  try {
    const stripe = (await getStripe());
    await Promise.all(orders.map(order => stripe.checkout.sessions.expire(order.stripeSessionId!)
      .catch(error => reportIncident({ kind: "checkout_expiry_failed", error, stripeSessionId: order.stripeSessionId!, permitId: id }))));
  } catch (error) {
    // Cancellation stays committed; late payments still go through automatic refunds.
    reportIncident({ kind: "checkout_expiry_failed", error });
  }
}
export async function refundOrder(orderId: string, amountCents: number, reason: string, staffId: string): Promise<Refund> {
  const v = refundSchema.parse({ amountCents, reason });
  const [order] = await db<Order>("SELECT * FROM orders WHERE id=$1", [orderId]);
  if (!order) throw new AppError("not_found", "Order not found.");
  const stripe = order.method === "stripe" ? (await getStripe()) : null;
  if (stripe && !order.stripePaymentIntentId) throw new AppError("payment_unavailable", "Payment reference missing.");
  const [requested] = await db<{ id: string }>(stripe
    ? "SELECT request_refund($1,$2,$3,$4) AS id"
    : "SELECT id, finish_refund(id,'succeeded',NULL) FROM (SELECT request_refund($1,$2,$3,$4) AS id) requested",
    [orderId,v.amountCents,v.reason,staffId]);
  if (stripe) {
    try {
      await submitStripeRefund(stripe, { id: requested.id, amountCents: v.amountCents, staffId }, order.stripePaymentIntentId!);
    } catch {
      throw new AppError("refund_pending", "Refund could not be confirmed. Check its status before retrying.");
    }
  }
  const [refund] = await db<Refund>("SELECT * FROM refunds WHERE id=$1", [requested.id]);
  return refund;
}
export async function listPayments(): Promise<PaymentRecord[]> {
  return db<PaymentRecord>(`SELECT o.*,p.code AS permit_code,p.plate,
    (SELECT coalesce(sum(r.amount_cents),0)::int FROM refunds r WHERE r.order_id=o.id AND r.status='succeeded') AS refunded_cents
    FROM orders o JOIN permits p ON p.id=o.permit_id ORDER BY o.created_at DESC,o.id`);
}

export interface StaffMember { userId: string; email: string; name: string | null }

export async function listStaff(): Promise<StaffMember[]> {
  return query<StaffMember>("SELECT user_id, email, name FROM staff WHERE removed_at IS NULL ORDER BY lower(email), user_id");
}

export async function listRemovedStaff(): Promise<StaffMember[]> {
  return query<StaffMember>("SELECT user_id,email,name FROM staff WHERE removed_at IS NOT NULL ORDER BY lower(email),user_id");
}

export async function removeStaff(userId: string, actorId: string): Promise<void> {
  await db("SELECT change_staff_access($1,$2,false)", [userId,actorId]);
}

export async function restoreStaff(userId: string, actorId: string): Promise<void> {
  await db("SELECT change_staff_access($1,$2,true)", [userId,actorId]);
}

export async function joinStaffProperty(user: StaffMember): Promise<StaffMember[]> {
  const [existing] = await query<{ removedAt: string | null }>("SELECT removed_at FROM staff WHERE user_id=$1", [user.userId]);
  if (existing?.removedAt) throw new AppError("invalid_input", "Removed by its staff. Ask them to restore your access.");
  return query<StaffMember>(`WITH joined AS (
    INSERT INTO staff(user_id,email,name) VALUES($1,$2,$3)
    ON CONFLICT(user_id) DO NOTHING
    RETURNING user_id,email,name
  ), audit AS (
    INSERT INTO audit_events(permit_id,actor,action,details)
      SELECT NULL,user_id::text,'staff_joined',jsonb_build_object('email',email) FROM joined
  ) SELECT * FROM joined`, [user.userId,user.email,user.name]);
}
