BEGIN;

-- Row level security keeps each property's rows apart only for roles it applies to. Supabase's postgres
-- role bypasses it, so a parking function run from the SQL editor or an admin script could read and change
-- every property's rows. Every function that changes data refuses such a role and needs a property set.
CREATE FUNCTION public.require_property_scope() RETURNS integer
  LANGUAGE plpgsql STABLE SET search_path TO 'public'
AS $$
BEGIN
  -- Row level security also skips a table's owner, so a member of any owner role is refused too.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
    OR EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND pg_has_role(current_user, relowner, 'MEMBER')) THEN
    RAISE EXCEPTION 'Parking functions run only through the app, which limits them to one property.'
      USING ERRCODE = '42501';
  END IF;
  RETURN current_property_id();
END $$;
REVOKE ALL ON FUNCTION public.require_property_scope() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.require_property_scope() TO parking_app;

DO $migration$
DECLARE
  fn record;
BEGIN
  FOR fn IN SELECT p.oid, p.proname, l.lanname, pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = 'public'::regnamespace AND p.provolatile = 'v'
      AND p.proname NOT IN ('current_property_id', 'require_property_scope')
  LOOP
    IF fn.lanname <> 'plpgsql' THEN
      RAISE EXCEPTION 'Function % changes data but is not plpgsql, so it cannot start with the property check', fn.proname;
    END IF;
    IF fn.definition !~ '\mBEGIN\M' THEN
      RAISE EXCEPTION 'Function % has no BEGIN to put the property check after', fn.proname;
    END IF;
    EXECUTE regexp_replace(fn.definition, '\mBEGIN\M', 'BEGIN PERFORM public.require_property_scope();');
  END LOOP;
END
$migration$;

COMMIT;
