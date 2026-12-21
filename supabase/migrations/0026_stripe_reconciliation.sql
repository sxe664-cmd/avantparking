ALTER TABLE stripe_accounts ADD COLUMN webhook_url text;
ALTER TABLE stripe_accounts ADD COLUMN readiness_checked_at timestamptz;
