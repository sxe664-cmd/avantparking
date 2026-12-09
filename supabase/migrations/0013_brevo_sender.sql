BEGIN;

DELETE FROM public.mail_account;
ALTER TABLE public.mail_account ADD COLUMN login text NOT NULL;

COMMIT;
