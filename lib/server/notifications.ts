import "server-only";
import { reportIncident } from "@/lib/server/incidents";
import { after } from "next/server";
import { DB_QUERY_BUDGET_MS, query } from "../db";
import type { Notification, Permit } from "../types";
import { sendPermitEmail } from "./email";
import { SMTP_SEND_TIMEOUT_MS } from "./mail-account";
import { getSettings, type LotSettings } from "./settings";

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
  await query("SELECT enqueue_due_notifications()", []);
  if (deadline - performance.now() < DB_QUERY_BUDGET_MS + deliveryBudgetMs) return;
  // A property that is not set up has no settings and nothing to send.
  let settings: LotSettings | undefined;
  for (let processed = 0; processed < limit && deadline - performance.now() >= deliveryBudgetMs; processed++) {
    const [job] = await query<Notification>("SELECT * FROM claim_notifications(1)", []);
    if (!job) break;
    let error: string | null = null;
    let ok = false;
    let lastFailure: unknown;
    try {
      const [permit] = await query<Permit & { currentDedupeKey: string }>(
        "SELECT p.*, $2::text || ':' || p.id || ':' || extract(epoch FROM p.ends_at)::text AS current_dedupe_key FROM permits p WHERE p.id=$1", [job.permitId, job.kind]);
      if (!permit) throw new Error("Notification permit not found");
      if (permit.status !== "active" || ((job.kind === "expiring" || job.kind === "expired") && job.dedupeKey !== permit.currentDedupeKey)) {
        ok = true;
        error = "skipped: stale";
      } else {
        const orderId = job.kind === "confirmation" || job.kind === "extension" ? job.dedupeKey.slice(job.kind.length + 1) : null;
        const [amount] = await query<{ amountCents: number }>(
          "SELECT coalesce(sum(amount_cents),0)::int AS amount_cents FROM orders WHERE permit_id=$1 AND status='paid' AND ($2::text IS NULL OR id::text=$2)", [permit.id,orderId]);
        if (job.kind === "expiring" && Date.parse(permit.endsAt) <= Date.now()) {
          error = "skipped: stale";
        } else {
          await sendPermitEmail(job.kind, permit, settings ??= await getSettings(), amount.amountCents, job.dedupeKey);
        }
        ok = true;
      }
    } catch (failure) { lastFailure = failure; error = failure instanceof Error ? failure.message : "Notification failed"; }
    if (!ok && job.attempts >= 5) reportIncident({ kind: "notification_gave_up", error: lastFailure, permitId: job.permitId, notificationId: job.id });
    await query("SELECT finish_notification($1,$2,$3)", [job.id,ok,error]);
  }
}
