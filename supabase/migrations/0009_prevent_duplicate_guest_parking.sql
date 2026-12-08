BEGIN;

CREATE OR REPLACE FUNCTION public.reserve_permit(p_room text,p_plate text,p_make text,p_color text,p_email text,p_mode text,p_quantity integer,p_unit_rate integer,p_amount integer,p_starts_at timestamptz,p_ends_at timestamptz,p_hold_until timestamptz)
RETURNS TABLE(permit_id uuid,order_id uuid,replaced_session_ids text[]) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE cap integer; used integer; pid uuid; oid uuid; sessions text[];
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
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
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,hold_expires_at)
 VALUES(pid,'initial','stripe',p_quantity,p_mode,p_unit_rate,p_amount,p_ends_at,'pending',p_hold_until) RETURNING id INTO oid;
 RETURN QUERY SELECT pid,oid,sessions;
END $$;

REVOKE EXECUTE ON FUNCTION public.reserve_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz) FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
  EXECUTE format('REVOKE EXECUTE ON FUNCTION public.reserve_permit(text,text,text,text,text,text,integer,integer,integer,timestamptz,timestamptz,timestamptz) FROM %I', role_name);
 END LOOP;
END;
$$;

COMMIT;
