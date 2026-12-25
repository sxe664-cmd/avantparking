export type ParkingMode = "hourly" | "overnight";
export type PermitStatus = "pending" | "active" | "cancelled" | "void";
export type PermitSource = "online" | "manual" | "complimentary";
export type OrderStatus = "pending" | "paid" | "void" | "refund_due";
export type RefundStatus = "pending" | "succeeded" | "failed";
export type NotificationKind = "confirmation" | "extension" | "expiring" | "expired";

export interface Settings {
  id: number;
  propertyName: string;
  capacity: number;
  hourlyRateCents: number;
  nightlyRateCents: number;
  hourlyEnabled: boolean;
  overnightEnabled: boolean;
  hourlyMaxHours: number;
  overnightDurations: number[];
  checkoutTime: string;
  timezone: string;
  reminderMinutes: number;
  notifyExpiring: boolean;
  notifyExpired: boolean;
}

export interface RegistrationInput {
  plate: string;
  make: string;
  email: string;
  mode: ParkingMode;
  quantity: number;
}

export interface Staff {
  userId: string;
  email: string;
  propertyId: number;
}

export interface Permit {
  id: string;
  code: string;
  plate: string;
  make: string | null;
  email: string;
  mode: ParkingMode;
  status: PermitStatus;
  source: PermitSource;
  startsAt: string;
  endsAt: string;
  createdBy: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
}

export interface Order {
  id: string;
  permitId: string;
  kind: "initial" | "extension";
  method: "stripe" | "offline";
  quantity: number;
  mode: ParkingMode;
  unitRateCents: number;
  amountCents: number;
  previousEndsAt: string | null;
  newEndsAt: string;
  status: OrderStatus;
  holdExpiresAt: string | null;
  stripeSessionId: string | null;
  stripeSessionClosedAt?: string | null;
  stripePaymentIntentId: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface Refund {
  id: string;
  orderId: string;
  amountCents: number;
  status: RefundStatus;
  stripeRefundId: string | null;
  reason: string;
  staffId: string | null;
  createdAt: string;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface AuditEvent {
  id: string;
  permitId: string;
  actor: string;
  action: string;
  details: { [key: string]: JsonValue };
  createdAt: string;
}

export interface Notification {
  id: string;
  permitId: string;
  kind: NotificationKind;
  dedupeKey: string;
  status: "pending" | "sending" | "sent" | "failed";
  attempts: number;
  nextAttemptAt: string;
  lockedAt: string | null;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface GuestPermit extends Permit {
  orders: (Order & { refundedCents: number; refundState?: "none" | RefundStatus })[];
}

export interface Dashboard {
  activeCount: number;
  capacity: number;
  available: number;
  revenueTodayCents: number;
  revenueWeekCents: number;
  revenueThirtyDaysCents: number;
  revenueMonthCents: number;
  held: number;
}

/** refundableCents: what staff can still refund across the permit's paid orders, so the row menu offers Refund only when it can work. */
export type PermitListItem = Permit & { refundableCents: number };
export const permitActions = ["extend", "refund", "cancel"] as const;
export type PermitAction = typeof permitActions[number];
export interface PermitDetail extends Permit {
  orders: Order[];
  refunds: Refund[];
  audit: AuditEvent[];
  notifications: Notification[];
}

export interface PaymentRecord extends Order {
  permitCode: string;
  plate: string;
  refundedCents: number;
}

export interface ExtensionInput { quantity: number; mode: ParkingMode }
export interface StaffCreateInput extends Omit<RegistrationInput, "make"> {
  make?: string;
  source: "manual" | "complimentary";
  amountCents: number;
}
export interface VehicleUpdateInput { plate: string; make?: string }
export interface StaffExtendInput {
  newEndsAt: string;
  expectedEndsAt: string;
  amountCents: number;
  note: string;
}
export interface CancelInput { reason: string }
export interface RefundInput { amountCents: number; reason: string }
export type SettingsInput = Omit<Settings, "id" | "propertyName">;
export interface PermitListFilters { q?: string; status?: PermitStatus | "expired" | "now" | "all" }
export interface Quote {
  startsAt: string;
  endsAt: string;
  unitRateCents: number;
  amountCents: number;
}
export type SettlementOutcome = "activated" | "extended" | "already_settled" | "refund_due";
export type ActionResult<T = undefined> =
  | { ok: true; data?: T }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };
