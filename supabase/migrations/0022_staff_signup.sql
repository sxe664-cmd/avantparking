BEGIN;

CREATE TABLE public.signup_policy (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  email_domain text
);
INSERT INTO public.signup_policy DEFAULT VALUES;
ALTER TABLE public.signup_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.signup_policy FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.hook_staff_signup(event jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path TO 'public' AS $$
DECLARE
  domain text;
  email text := event->'user'->>'email';
BEGIN
  SELECT email_domain INTO domain FROM public.signup_policy;
  IF domain IS NOT NULL AND (email IS NULL OR right(lower(email), length(domain) + 1) <> '@' || lower(domain)) THEN
    RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'Use your @' || domain || ' work email.'));
  END IF;
  RETURN '{}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION public.hook_staff_signup(jsonb) FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
    GRANT EXECUTE ON FUNCTION public.hook_staff_signup(jsonb) TO supabase_auth_admin;
    GRANT SELECT ON TABLE public.signup_policy TO supabase_auth_admin;
    CREATE POLICY auth_signup_policy ON public.signup_policy FOR SELECT TO supabase_auth_admin USING (true);
  END IF;
END $$;

ALTER TABLE public.staff ADD COLUMN name text;
ALTER TABLE public.settings
  ALTER COLUMN hourly_durations SET DEFAULT ARRAY[1,2,4,8,12],
  ALTER COLUMN overnight_durations SET DEFAULT ARRAY[1,2,3,4,5,7],
  ALTER COLUMN checkout_time SET DEFAULT '11:00',
  ALTER COLUMN reminder_minutes SET DEFAULT 30;

COMMIT;
