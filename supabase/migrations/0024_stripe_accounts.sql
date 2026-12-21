CREATE TABLE public.stripe_accounts (
  property_id integer PRIMARY KEY DEFAULT public.current_property_id() REFERENCES public.properties(id),
  secret_key_ciphertext text NOT NULL,
  livemode boolean NOT NULL,
  stripe_account_id text,
  charges_enabled boolean NOT NULL DEFAULT false,
  details_reason text,
  webhook_endpoint_id text,
  webhook_secret_ciphertext text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
ALTER TABLE public.stripe_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_accounts FROM PUBLIC, anon, authenticated;
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname = 'service_role' LOOP
    EXECUTE format('REVOKE ALL ON public.stripe_accounts FROM %I', role_name);
  END LOOP;
END $$;
CREATE POLICY property_scope ON public.stripe_accounts FOR ALL TO parking_app
  USING (property_id = (SELECT public.current_property_id()))
  WITH CHECK (property_id = (SELECT public.current_property_id()));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stripe_accounts TO parking_app;
ALTER TABLE public.audit_events ALTER COLUMN permit_id DROP NOT NULL;
ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_subject_check
  CHECK ((action = 'stripe_account_saved' AND permit_id IS NULL)
    OR (action <> 'stripe_account_saved' AND permit_id IS NOT NULL));
