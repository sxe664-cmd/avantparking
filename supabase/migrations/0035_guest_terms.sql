ALTER TABLE public.orders ADD COLUMN terms_version text, ADD COLUMN terms_accepted_at timestamptz;
DO $migration$
BEGIN
  EXECUTE format('ALTER TABLE public.orders ADD CONSTRAINT initial_order_terms CHECK (kind <> %L OR method <> %L OR created_at < %L::timestamptz OR (terms_version IS NOT NULL AND length(terms_version)>0 AND terms_accepted_at IS NOT NULL))', 'initial', 'stripe', clock_timestamp());
END $migration$;
DROP FUNCTION public.reserve_guest_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text);
DROP FUNCTION public.reserve_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz);
CREATE OR REPLACE FUNCTION public.reserve_permit(p_room text,p_plate text,p_make text,p_color text,p_email text,p_mode text,p_quantity integer,p_unit_rate integer,p_amount integer,p_starts_at timestamptz,p_ends_at timestamptz,p_hold_until timestamptz,p_terms_version text DEFAULT NULL)
RETURNS TABLE(permit_id uuid,order_id uuid,replaced_session_ids text[]) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE cap integer; used integer; pid uuid; oid uuid; sessions text[];
BEGIN
 PERFORM public.require_property_scope();
 SELECT capacity INTO cap FROM settings WHERE property_id=public.current_property_id() FOR UPDATE;
 IF EXISTS (SELECT 1 FROM permits WHERE plate=p_plate AND lower(email)=lower(p_email) AND status='active' AND ends_at>now()) THEN
  RAISE EXCEPTION 'already_has_parking';
 END IF;
 SELECT coalesce(array_agg(o.stripe_session_id) FILTER(WHERE o.stripe_session_id IS NOT NULL),'{}') INTO sessions
 FROM orders o JOIN permits p ON p.id=o.permit_id WHERE p.plate=p_plate AND lower(p.email)=lower(p_email) AND p.status='pending' AND o.status='pending';
 UPDATE orders o SET status='void' FROM permits p WHERE p.id=o.permit_id AND p.plate=p_plate AND lower(p.email)=lower(p_email) AND p.status='pending' AND o.status='pending';
 UPDATE permits SET status='void' WHERE plate=p_plate AND lower(email)=lower(p_email) AND status='pending';
 used:=occupied_count();
 IF used>=cap THEN RAISE EXCEPTION 'capacity_full'; END IF;
 INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at)
 VALUES(p_room,p_plate,p_make,p_color,p_email,p_mode,'pending','online',p_starts_at,p_ends_at) RETURNING id INTO pid;
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,hold_expires_at,terms_version,terms_accepted_at)
 VALUES(pid,'initial','stripe',p_quantity,p_mode,p_unit_rate,p_amount,p_ends_at,'pending',p_hold_until,p_terms_version,CASE WHEN p_terms_version IS NOT NULL THEN now() END) RETURNING id INTO oid;
 RETURN QUERY SELECT pid,oid,sessions;
END $$;

CREATE OR REPLACE FUNCTION public.reserve_guest_permit(
  p_room text, p_plate text, p_make text, p_color text, p_email text, p_mode text,
  p_quantity integer, p_unit_rate integer, p_amount integer, p_starts_at timestamptz,
  p_ends_at timestamptz, p_hold_until timestamptz, p_phone text, p_terms_version text DEFAULT NULL
)
RETURNS TABLE(permit_id uuid, order_id uuid, replaced_session_ids text[])
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  vehicle_make text := regexp_replace(p_make, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  vehicle_color text := NULLIF(regexp_replace(p_color, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  room_number text := NULLIF(regexp_replace(p_room, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
BEGIN
  PERFORM public.require_property_scope();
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
      p_unit_rate,p_amount,p_starts_at,p_ends_at,p_hold_until,p_terms_version) r;
  UPDATE permits SET phone=p_phone WHERE id=permit_id;
  RETURN NEXT;
END;
$$;


REVOKE ALL ON FUNCTION public.reserve_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.reserve_guest_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text) TO parking_app;
GRANT EXECUTE ON FUNCTION public.reserve_guest_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz,text,text) TO parking_app;
