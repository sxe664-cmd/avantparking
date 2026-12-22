BEGIN;

-- Exact addresses allowed besides the domain, such as one tester's inbox on a test site. Production leaves it empty.
ALTER TABLE public.signup_policy ADD COLUMN allowed_emails text[] NOT NULL DEFAULT '{}';

CREATE OR REPLACE FUNCTION public.hook_staff_signup(event jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path TO 'public' AS $$
DECLARE
  domain text;
  allowed text[];
  email text := lower(event->'user'->>'email');
BEGIN
  SELECT email_domain, allowed_emails INTO domain, allowed FROM public.signup_policy;
  IF domain IS NOT NULL AND (email IS NULL OR (right(email, length(domain) + 1) <> '@' || lower(domain) AND NOT email = ANY(allowed))) THEN
    RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'Use your @' || domain || ' work email.'));
  END IF;
  RETURN '{}'::jsonb;
END $$;

COMMIT;
