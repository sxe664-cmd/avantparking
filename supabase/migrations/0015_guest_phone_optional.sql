BEGIN;

-- Guests are no longer asked for a phone number. The arguments are unchanged, so the
-- previously deployed app keeps working against this database.
CREATE OR REPLACE FUNCTION public.reserve_guest_permit(
  p_room text, p_plate text, p_make text, p_color text, p_email text, p_mode text,
  p_quantity integer, p_unit_rate integer, p_amount integer, p_starts_at timestamptz,
  p_ends_at timestamptz, p_hold_until timestamptz, p_phone text
)
RETURNS TABLE(permit_id uuid, order_id uuid, replaced_session_ids text[])
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  vehicle_make text := regexp_replace(p_make, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  vehicle_color text := NULLIF(regexp_replace(p_color, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  room_number text := NULLIF(regexp_replace(p_room, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
BEGIN
  IF p_plate IS NULL OR p_plate !~ '^[A-Z0-9]{2,8}$' THEN
    RAISE EXCEPTION 'invalid_license_plate' USING ERRCODE = 'check_violation';
  END IF;
  IF vehicle_make IS NULL OR vehicle_make = '' THEN
    RAISE EXCEPTION 'vehicle_make_required' USING ERRCODE = 'check_violation';
  END IF;
  IF p_phone !~ '^\+?[0-9]{7,15}$' THEN
    RAISE EXCEPTION 'invalid_phone';
  END IF;
  SELECT r.permit_id, r.order_id, r.replaced_session_ids
    INTO STRICT permit_id, order_id, replaced_session_ids
    FROM reserve_permit(room_number,p_plate,vehicle_make,vehicle_color,p_email,p_mode,p_quantity,
      p_unit_rate,p_amount,p_starts_at,p_ends_at,p_hold_until) r;
  UPDATE permits SET phone=p_phone WHERE id=permit_id;
  RETURN NEXT;
END;
$$;

COMMIT;
