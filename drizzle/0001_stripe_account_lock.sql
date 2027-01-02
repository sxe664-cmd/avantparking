-- Refunds go through the Stripe account that took the payment, so once a property has a Stripe order its account stays.
CREATE TRIGGER stripe_account_switch BEFORE UPDATE ON stripe_accounts
WHEN OLD.stripe_account_id IS NOT NULL AND OLD.stripe_account_id IS NOT NEW.stripe_account_id
  AND EXISTS (SELECT 1 FROM orders WHERE property_id = NEW.property_id AND method = 'stripe')
BEGIN
  SELECT RAISE(ABORT, 'stripe_account_locked');
END;
