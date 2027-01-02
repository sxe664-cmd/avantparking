import "server-only";
import { withProperty } from "@/lib/db";
import { transaction } from "@/lib/sqlite";
import { resumeSetupStep } from "./steps";

export async function setupDestination(propertyId?: number): Promise<string> {
  if (propertyId === undefined) return resumeSetupStep(false, false);
  return withProperty(propertyId, async () => {
    const [state] = transaction(tx => tx.query<{ lotSaved: number; completed: number; stripeSaved: number }>(`
      SELECT EXISTS(SELECT 1 FROM settings) AS lot_saved,
        setup_completed_at IS NOT NULL AS completed,
        EXISTS(SELECT 1 FROM stripe_accounts) AS stripe_saved
      FROM properties`));
    return resumeSetupStep(true, Boolean(state.lotSaved), Boolean(state.completed), Boolean(state.stripeSaved));
  });
}
