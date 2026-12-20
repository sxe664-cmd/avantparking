BEGIN;

-- The property a request works on. lib/db.ts sets it per transaction; nothing else should.
-- Unset means a code path forgot its scope, so fail instead of returning nothing.
CREATE FUNCTION public.current_property_id() RETURNS integer LANGUAGE plpgsql STABLE AS $$
DECLARE
  property integer := nullif(current_setting('app.property_id', true), '')::integer;
BEGIN
  IF property IS NULL THEN
    RAISE EXCEPTION 'No property is set for this database request.' USING ERRCODE = '42501';
  END IF;
  RETURN property;
END $$;
REVOKE ALL ON FUNCTION public.current_property_id() FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.current_property_id() FROM %I', role_name);
  END LOOP;
END $$;

-- The app switches to this role for each request, so row level security applies to it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parking_app') THEN
    CREATE ROLE parking_app NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT parking_app TO %I WITH SET TRUE', current_user);
END $$;
GRANT USAGE ON SCHEMA public TO parking_app;

-- Settings and the mail account were single rows; each property now has its own.
ALTER TABLE public.settings DROP CONSTRAINT settings_id_check, ADD CHECK (id = property_id);
ALTER TABLE public.mail_account DROP CONSTRAINT mail_account_id_check, ADD CHECK (id = property_id);

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['settings', 'mail_account', 'staff', 'permits', 'orders', 'refunds', 'audit_events', 'notifications'] LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN property_id SET DEFAULT public.current_property_id()', name);
    EXECUTE format('CREATE POLICY property_scope ON public.%I FOR ALL TO parking_app
      USING (property_id = (SELECT public.current_property_id())) WITH CHECK (property_id = (SELECT public.current_property_id()))', name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO parking_app', name);
  END LOOP;
END $$;
CREATE POLICY property_scope ON public.properties FOR ALL TO parking_app
  USING (id = (SELECT public.current_property_id())) WITH CHECK (id = (SELECT public.current_property_id()));
GRANT SELECT ON public.properties TO parking_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO parking_app;

-- Every function locked settings row 1. Lock the current property's row instead.
DO $$
DECLARE
  fn oid;
BEGIN
  FOR fn IN SELECT oid FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc LIKE '%FROM settings WHERE id=1%' LOOP
    EXECUTE replace(pg_get_functiondef(fn), 'FROM settings WHERE id=1', 'FROM settings WHERE property_id=public.current_property_id()');
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc ~* '\mid\s*=\s*1\M') THEN
    RAISE EXCEPTION 'A function still reads a fixed settings row.';
  END IF;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO parking_app;

-- Lookups start with the property.
DROP INDEX public.permits_occupancy_idx;
CREATE INDEX permits_occupancy_idx ON public.permits (property_id, status, ends_at);
DROP INDEX public.permits_identity_idx;
CREATE INDEX permits_identity_idx ON public.permits (property_id, plate, email);

-- Repeat limits belong to a property. They are only a cache of recent posts, so start empty.
DELETE FROM public.incident_alert_limits;
ALTER TABLE public.incident_alert_limits DROP CONSTRAINT incident_alert_limits_pkey, DROP COLUMN property,
  ADD COLUMN property_id integer NOT NULL REFERENCES public.properties(id),
  ADD PRIMARY KEY (property_id, kind, fingerprint);

COMMIT;
