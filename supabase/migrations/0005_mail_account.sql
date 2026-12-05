CREATE TABLE public.mail_account (
  id integer PRIMARY KEY CHECK (id = 1),
  address text NOT NULL,
  sender_name text NOT NULL,
  password_ciphertext text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL
);

ALTER TABLE public.mail_account ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.mail_account FROM PUBLIC;

DO $$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.mail_account FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
