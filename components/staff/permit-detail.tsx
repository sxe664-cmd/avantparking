"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { cancelStaffPermit, correctVehicle, extendPermit, refundPayment } from "@/app/staff/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { ActionResult, PermitAction, PermitDetail } from "@/lib/types";
import { cancelSchema, refundSchema, staffExtendSchema, vehicleUpdateSchema } from "@/lib/validation";
import { AmountField, usdToCents, VehicleFields } from "./permit-fields";
import { StaffStatus } from "./staff-status";

type Operation = "vehicle" | "extend" | "cancel" | { refund: string };

const localMinute = "yyyy-MM-dd'T'HH:mm";

export function PermitDetailSheet({ permit, status, timezone, closeHref, initialAction }: {
  permit: PermitDetail;
  status: string;
  timezone: string;
  closeHref: string;
  /** Set when staff picked an action from the row menu: the panel opens at that step. */
  initialAction?: PermitAction;
}) {
  const router = useRouter();
  const headingId = useId();
  const returnFocus = useRef<HTMLElement | null>(null);
  const formHeading = useRef<HTMLLegendElement>(null);
  const ordersHeading = useRef<HTMLHeadingElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const date = (value: string) => formatDateTime(value, timezone);
  const refundable = (id: string, amount: number) => amount - permit.refunds
    .filter((refund) => refund.orderId === id && refund.status !== "failed")
    .reduce((total, refund) => total + refund.amountCents, 0);
  const canExtend = permit.status === "active";
  const canCancel = permit.status === "active" || permit.status === "pending";
  const refundableOrders = permit.orders.filter((order) =>
    (order.status === "paid" || order.status === "refund_due") && refundable(order.id, order.amountCents) > 0);
  // One payment goes straight to its refund form; several need staff to pick which one.
  const pickRefund = initialAction === "refund" && refundableOrders.length > 1;
  const startAt: Operation | null = initialAction === "extend" && canExtend ? "extend"
    : initialAction === "cancel" && canCancel ? "cancel"
    : initialAction === "refund" && refundableOrders.length === 1 ? { refund: refundableOrders[0].id }
    : null;
  const [operation, setOperation] = useState<Operation | null>(startAt);
  const refundOrder = operation && typeof operation === "object"
    ? permit.orders.find((order) => order.id === operation.refund)
    : undefined;
  const operationTitle = operation === "vehicle" ? "Correct vehicle"
    : operation === "extend" ? "Extend permit"
    : operation === "cancel" ? "Cancel permit" : "Refund payment";

  useEffect(() => {
    if (operation) formHeading.current?.focus();
  }, [operation]);

  useEffect(() => {
    if (!initialAction) return;
    // Drop the action from the address so a refresh reopens the panel, not the form.
    const url = new URL(window.location.href);
    url.searchParams.delete("action");
    window.history.replaceState(window.history.state, "", url);
  }, [initialAction]);

  function choose(next: Operation | null) {
    setError("");
    setOperation(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const amountCents = usdToCents(fields.get("amount"));
    let task: () => Promise<ActionResult<void>>;
    let message: string;

    if (operation === "vehicle") {
      const parsed = vehicleUpdateSchema.safeParse(Object.fromEntries(fields));
      if (!parsed.success) return setError(parsed.error.issues[0].message);
      task = () => correctVehicle(permit.id, parsed.data);
      message = "Vehicle updated.";
    } else if (operation === "extend") {
      const value = String(fields.get("newEndsAt") ?? "");
      const end = fromZonedTime(value, timezone);
      if (!Number.isFinite(end.getTime()) || formatInTimeZone(end, timezone, localMinute) !== value) {
        return setError("Choose a valid end date and time in the property timezone.");
      }
      const parsed = staffExtendSchema.safeParse({
        newEndsAt: end.toISOString(),
        expectedEndsAt: new Date(permit.endsAt).toISOString(),
        amountCents,
        note: fields.get("note"),
      });
      if (!parsed.success) return setError(parsed.error.issues[0].message);
      if (!window.confirm(`Extend permit ${permit.code} to ${date(parsed.data.newEndsAt)}? Desk payment: ${formatMoney(amountCents)}.`)) return;
      task = () => extendPermit(permit.id, parsed.data);
      message = "Permit extended.";
    } else if (operation === "cancel") {
      const parsed = cancelSchema.safeParse({ reason: fields.get("reason") });
      if (!parsed.success) return setError(parsed.error.issues[0].message);
      if (!window.confirm(`Cancel permit ${permit.code} for ${permit.plate}? The parking authorization will end immediately.`)) return;
      task = () => cancelStaffPermit(permit.id, parsed.data);
      message = "Permit cancelled.";
    } else if (refundOrder) {
      const parsed = refundSchema.safeParse({ amountCents, reason: fields.get("reason") });
      if (!parsed.success) return setError(parsed.error.issues[0].message);
      const confirmation = refundOrder.method === "stripe"
        ? `Refund ${formatMoney(amountCents)} to the original card for permit ${permit.code}?`
        : `Record that ${formatMoney(amountCents)} was returned at the desk for permit ${permit.code}?`;
      if (!window.confirm(confirmation)) return;
      task = () => refundPayment(refundOrder.id, parsed.data);
      message = "Refund request recorded.";
    } else {
      return;
    }

    setPending(true);
    setError("");
    try {
      const result = await task();
      if (!result.ok) {
        setError(result.error);
        toast.error(result.error);
        return;
      }
      toast.success(message);
      choose(null);
    } catch {
      setError("Could not confirm the change. Refresh before retrying.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !pending) router.replace(closeHref, { scroll: false }); }}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl"
        onOpenAutoFocus={(event) => {
          if (document.activeElement instanceof HTMLElement) returnFocus.current = document.activeElement;
          const start = operation ? formHeading.current : pickRefund ? ordersHeading.current : null;
          if (start) {
            event.preventDefault();
            start.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          const link = returnFocus.current?.isConnected && returnFocus.current !== document.body
            ? returnFocus.current : document.getElementById(`permit-${permit.id}`);
          if (link) {
            event.preventDefault();
            link.focus({ preventScroll: true });
          }
        }}>
        <SheetHeader className="border-b px-5 py-5 sm:px-6">
          <SheetTitle className="pr-6 text-xl">{permit.plate} <span className="text-muted-foreground">· {permit.code}</span></SheetTitle>
          <SheetDescription>{permit.email}</SheetDescription>
        </SheetHeader>
        <div className="grid gap-5 px-5 py-5 sm:px-6">
          <dl className="grid gap-3 text-sm sm:grid-cols-2 [&_dt]:text-xs [&_dt]:text-muted-foreground">
            <div><dt>Status</dt><dd className="mt-1"><StaffStatus status={status} /></dd></div>
            <div><dt>Vehicle</dt><dd>{permit.make || "No make recorded"}</dd></div>
            <div><dt>Valid from</dt><dd>{date(permit.startsAt)}</dd></div>
            <div><dt>Valid until</dt><dd>{date(permit.endsAt)}</dd></div>
            <div><dt>Type</dt><dd className="capitalize">{permit.mode} · {permit.source}</dd></div>
            {permit.cancelledAt && <div><dt>Cancelled {date(permit.cancelledAt)}</dt><dd className="break-words">{permit.cancelReason}</dd></div>}
          </dl>
          {!operation && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => choose("vehicle")}>Correct vehicle</Button>
              {canExtend && <Button type="button" variant="outline" size="sm" onClick={() => choose("extend")}>Extend permit</Button>}
              {canCancel &&
                <Button type="button" variant="outline" size="sm" className="text-destructive" onClick={() => choose("cancel")}>Cancel permit</Button>}
            </div>
          )}
          {operation && (
            <form key={refundOrder?.id ?? operationTitle} method="post" aria-labelledby={headingId} onSubmit={submit} className="rounded-md border bg-card p-3">
              <fieldset className="grid min-w-0 gap-3" disabled={pending}>
                <legend id={headingId} ref={formHeading} tabIndex={-1} className="mb-2 text-sm font-semibold">{operationTitle}</legend>
                {operation === "vehicle" && <VehicleFields vehicle={{ plate: permit.plate, make: permit.make ?? "" }} />}
                {operation === "extend" && (
                  <>
                    <Label className="grid gap-1.5">New end time ({timezone})
                      <Input type="datetime-local" name="newEndsAt" required />
                    </Label>
                    <AmountField defaultValue="0.00" />
                    <Label className="grid gap-1.5">Note<Textarea name="note" maxLength={1000} required /></Label>
                  </>
                )}
                {refundOrder && (
                  <>
                    <p className="text-sm text-muted-foreground">{formatMoney(refundable(refundOrder.id, refundOrder.amountCents))} available to refund from the {refundOrder.kind} payment.</p>
                    {refundOrder.method === "offline" && <p className="text-sm text-muted-foreground">Return the money at the desk before recording this refund.</p>}
                    <AmountField min="0.01" max={(refundable(refundOrder.id, refundOrder.amountCents) / 100).toFixed(2)} />
                  </>
                )}
                {(operation === "cancel" || refundOrder) &&
                  <Label className="grid gap-1.5">Reason<Textarea name="reason" maxLength={1000} required /></Label>}
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant={operation === "cancel" ? "destructive" : "default"}>{pending ? "Saving…" : operationTitle}</Button>
                  <Button type="button" variant="outline" onClick={() => choose(null)}>Back</Button>
                </div>
              </fieldset>
            </form>
          )}
          <section className="grid gap-2.5 border-t pt-4">
            <h2 ref={ordersHeading} tabIndex={-1} className="text-sm font-semibold outline-none">Orders</h2>
            {pickRefund && !operation && <p role="status" className="text-sm text-muted-foreground">Choose the payment to refund.</p>}
            {!permit.orders.length && <p className="text-sm text-muted-foreground">No orders.</p>}
            {permit.orders.map((order) => (
              <div key={order.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
                <div>
                  <p className="font-medium"><span className="capitalize">{order.kind}</span> · {formatMoney(order.amountCents)} · {order.method === "stripe" ? "Card" : "Desk"}</p>
                  <p className="text-xs text-muted-foreground">{date(order.paidAt ?? order.createdAt)}</p>
                  {order.status === "refund_due" && refundable(order.id, order.amountCents) > 0 &&
                    !permit.refunds.some((refund) => refund.orderId === order.id && refund.status === "pending") &&
                    permit.refunds.some((refund) => refund.orderId === order.id && refund.status === "failed") &&
                    <p className="mt-1 text-xs font-medium text-destructive">Refund needs attention</p>}
                </div>
                <div className="flex items-center gap-2">
                  <StaffStatus status={order.status} />
                  {!operation && refundableOrders.includes(order) && (
                    <Button type="button" variant="outline" size="sm" onClick={() => choose({ refund: order.id })}>Refund</Button>
                  )}
                </div>
              </div>
            ))}
          </section>
          <section className="grid gap-2 border-t pt-4">
            <h2 className="text-sm font-semibold">Refunds</h2>
            {!permit.refunds.length && <p className="text-sm text-muted-foreground">No refunds.</p>}
            {permit.refunds.map((refund) => (
              <div key={refund.id} className="flex items-start justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="break-words">{formatMoney(refund.amountCents)} · {refund.reason}</p>
                  <p className="text-xs text-muted-foreground">{date(refund.createdAt)}</p>
                </div>
                <StaffStatus status={refund.status} />
              </div>
            ))}
          </section>
          <section className="grid gap-2 border-t pt-4">
            <h2 className="text-sm font-semibold">Notifications</h2>
            {!permit.notifications.length && <p className="text-sm text-muted-foreground">No notifications.</p>}
            {permit.notifications.map((notification) => (
              <div key={notification.id} className="flex items-start justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="capitalize">{notification.kind}</p>
                  <p className="text-xs text-muted-foreground">{date(notification.sentAt ?? notification.createdAt)} · {notification.attempts} {notification.attempts === 1 ? "attempt" : "attempts"}</p>
                  {notification.lastError && <p className="text-xs break-words text-muted-foreground">{notification.lastError}</p>}
                </div>
                <StaffStatus status={notification.status} />
              </div>
            ))}
          </section>
          <section className="grid gap-2 border-t pt-4">
            <h2 className="text-sm font-semibold">Audit trail</h2>
            {!permit.audit.length && <p className="text-sm text-muted-foreground">No audit events.</p>}
            {permit.audit.map((entry) => (
              <details key={entry.id} className="rounded-md border px-3 py-2 text-sm">
                <summary className="cursor-pointer"><span className="capitalize">{entry.action.replaceAll("_", " ")}</span> <span className="text-xs text-muted-foreground">· {date(entry.createdAt)}</span></summary>
                <p className="mt-1 text-xs break-all text-muted-foreground">Actor {entry.actor}</p>
                <dl className="mt-1 text-xs">
                  {Object.entries(entry.details).map(([key, value]) => (
                    <div key={key} className="flex flex-wrap gap-x-2 break-all"><dt className="capitalize text-muted-foreground">{key.replaceAll("_", " ")}</dt><dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd></div>
                  ))}
                </dl>
              </details>
            ))}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
