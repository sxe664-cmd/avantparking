BEGIN;

ALTER TABLE public.permits ADD COLUMN phone text CHECK (phone ~ '^\+?[0-9]{7,15}$');

CREATE FUNCTION public.reserve_guest_permit(
  p_room text, p_plate text, p_make text, p_color text, p_email text, p_mode text,
  p_quantity integer, p_unit_rate integer, p_amount integer, p_starts_at timestamptz,
  p_ends_at timestamptz, p_hold_until timestamptz, p_phone text
)
RETURNS TABLE(permit_id uuid, order_id uuid, replaced_session_ids text[])
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^\+?[0-9]{7,15}$' THEN
    RAISE EXCEPTION 'invalid_phone';
  END IF;
  SELECT r.permit_id, r.order_id, r.replaced_session_ids
    INTO STRICT permit_id, order_id, replaced_session_ids
    FROM reserve_permit(p_room,p_plate,p_make,p_color,p_email,p_mode,p_quantity,
      p_unit_rate,p_amount,p_starts_at,p_ends_at,p_hold_until) r;
  UPDATE permits SET phone=p_phone WHERE id=permit_id;
  RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reserve_guest_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text) FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.reserve_guest_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text) FROM %I', role_name);
  END LOOP;
END;
$$;

COMMIT;
