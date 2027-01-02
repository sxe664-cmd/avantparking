import "server-only";
import { DB_QUERY_BUDGET_MS } from "../db";
import { transaction } from "../sqlite";
import { reconcileStripeRefund } from "./refunds";
import { getStripe, STRIPE_REQUEST_TIMEOUT_MS } from "./stripe";

export async function runRecentRefundJob(deadline: number): Promise<void> {
  const recordBudget = 2 * DB_QUERY_BUDGET_MS;
  if (deadline - performance.now() < DB_QUERY_BUDGET_MS + STRIPE_REQUEST_TIMEOUT_MS + recordBudget) return;
  const orders = transaction(tx => tx.query("SELECT 1 FROM orders WHERE method='stripe' AND stripe_payment_intent_id IS NOT NULL LIMIT 1"));
  if (!orders.length || deadline - performance.now() < STRIPE_REQUEST_TIMEOUT_MS + recordBudget) return;
  // A card issuer can bounce a refund up to 30 days after it was made, so look back further than that.
  const refunds = (await getStripe()).refunds.list({ created: { gte: Math.floor(Date.now() / 1_000) - 40 * 24 * 3_600 }, limit: 100 });
  const errors: unknown[] = [];
  for await (const refund of refunds) {
    // The next step of this loop may fetch another page.
    if (deadline - performance.now() < STRIPE_REQUEST_TIMEOUT_MS + recordBudget) break;
    try {
      await reconcileStripeRefund(refund);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Recent Stripe refund reconciliation failed");
}
