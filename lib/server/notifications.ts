import "server-only";
import { reportIncident } from "@/lib/server/incidents";
import { after } from "next/server";
import { DB_QUERY_BUDGET_MS } from "../db";
import { transaction } from "../sqlite";
import { noticeKey, enqueueDueNotifications, claimNotification, finishNotification } from "./job-records";
import type { Permit, Settings } from "../types";
import { sendPermitEmail } from "./email";
import { SMTP_SEND_TIMEOUT_MS } from "./mail-account";
import { getSettings } from "./settings";

const setupBudgetMs = 2 * DB_QUERY_BUDGET_MS;
// Claim, permit, paid amount, mail account and finish each use one query.
const deliveryBudgetMs = 5 * DB_QUERY_BUDGET_MS + SMTP_SEND_TIMEOUT_MS + 2_000;

export async function scheduleNotifications(): Promise<void> {
  const run = () => runNotificationJob(performance.now() + setupBudgetMs + deliveryBudgetMs + 1_000, 1)
    .catch((error) => reportIncident({ kind: "notification_job_failed", error }));
  try {
    after(run);
  } catch {
    await run();
  }
}

export async function runNotificationJob(deadline: number, limit = 20): Promise<void> {
  if (deadline - performance.now() < setupBudgetMs) return;
  transaction(enqueueDueNotifications);
  if (deadline - performance.now() < DB_QUERY_BUDGET_MS + deliveryBudgetMs) return;
  // A property that is not set up has no settings and nothing to send.
  let settings: Settings | undefined;
  for (let processed = 0; processed < limit && deadline - performance.now() >= deliveryBudgetMs; processed++) {
    const job = transaction(claimNotification);
    if (!job) break;
    let error: string | null = null;
    let ok = false;
    let lastFailure: unknown;
    try {
      const permit = transaction((tx) => tx.query<Permit>(
        "SELECT * FROM permits WHERE id=$1", [job.permitId])[0]);
      if (!permit) throw new Error("Notification permit not found");
      if (permit.status !== "active" || ((job.kind === "expiring" || job.kind === "expired") && job.dedupeKey !== noticeKey(job.kind, permit.id, permit.endsAt))) {
        ok = true;
        error = "skipped: stale";
      } else {
        const orderId = job.kind === "confirmation" || job.kind === "extension" ? job.dedupeKey.slice(job.kind.length + 1) : null;
        const { amount, now } = transaction((tx) => ({
          amount: tx.query<{ amountCents: number }>(
            "SELECT coalesce(sum(amount_cents),0) AS amount_cents FROM orders WHERE permit_id=$1 AND status='paid' AND ($2 IS NULL OR id=$2)", [permit.id, orderId])[0],
          now: tx.now,
        }));
        if (job.kind === "expiring" && Date.parse(permit.endsAt) <= Date.parse(now)) {
          error = "skipped: stale";
        } else {
          await sendPermitEmail(job.kind, permit, settings ??= await getSettings(), amount.amountCents, job.dedupeKey);
        }
        ok = true;
      }
    } catch (failure) { lastFailure = failure; error = failure instanceof Error ? failure.message : "Notification failed"; }
    if (!ok && job.attempts >= 5) reportIncident({ kind: "notification_gave_up", error: lastFailure, permitId: job.permitId, notificationId: job.id });
    transaction((tx) => finishNotification(tx, { id: job.id, ok, error }));
  }
}
