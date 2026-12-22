import "server-only";
import { query, withProperty } from "@/lib/db";
import { resumeSetupStep } from "./steps";

export async function setupDestination(propertyId?: number): Promise<string> {
  if (propertyId === undefined) return resumeSetupStep(false, false);
  return withProperty(propertyId, async () => {
    const [state] = await query<{ lotSaved: boolean; completed: boolean; stripeSaved: boolean; mailSaved: boolean }>(`
      SELECT EXISTS(SELECT 1 FROM settings WHERE property_id=current_property_id()) AS lot_saved,
        setup_completed_at IS NOT NULL AS completed,
        EXISTS(SELECT 1 FROM stripe_accounts WHERE property_id=current_property_id()) AS stripe_saved,
        EXISTS(SELECT 1 FROM mail_account WHERE property_id=current_property_id()) AS mail_saved
      FROM properties WHERE id=current_property_id()`);
    return resumeSetupStep(true, state.lotSaved, state.completed, state.stripeSaved, state.mailSaved);
  });
}
