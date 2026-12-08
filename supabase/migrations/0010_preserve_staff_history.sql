BEGIN;

-- Staff identities retain permit and refund history after Supabase Auth user deletion.
ALTER TABLE public.staff DROP CONSTRAINT IF EXISTS staff_user_id_fkey;

COMMIT;
