ALTER TABLE public.staff ADD COLUMN removed_at timestamptz;
ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_subject_check;
ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_subject_check CHECK (
 (action IN ('stripe_account_saved','settings_saved','email_account_saved','staff_removed','staff_joined') AND permit_id IS NULL)
 OR (action NOT IN ('stripe_account_saved','settings_saved','email_account_saved','staff_removed','staff_joined') AND permit_id IS NOT NULL));
