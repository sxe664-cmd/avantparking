ALTER TABLE public.mail_account ADD COLUMN reply_to text, ADD COLUMN delivery_failed_at timestamptz;
