BEGIN;

CREATE OR REPLACE FUNCTION reserve_extension(p_permit_id uuid,p_quantity integer,p_mode text,p_unit_rate integer,p_amount integer,p_previous_ends_at timestamptz,p_new_ends_at timestamptz,p_hold_until timestamptz)
RETURNS TABLE(order_id uuid,replaced_session_ids text[]) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits; oid uuid; sessions text[];
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO p FROM permits WHERE id=p_permit_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF p.status<>'active' OR p.ends_at<=now() THEN RAISE EXCEPTION 'not_extendable'; END IF;
 IF p.ends_at IS DISTINCT FROM p_previous_ends_at THEN RAISE EXCEPTION 'stale_quote'; END IF;
 SELECT coalesce(array_agg(stripe_session_id),'{}') INTO sessions FROM orders
 WHERE permit_id=p_permit_id AND kind='extension' AND stripe_session_id IS NOT NULL
 AND (status='pending' OR (status='void' AND stripe_session_closed_at IS NULL));
 UPDATE orders SET status='void' WHERE permit_id=p_permit_id AND kind='extension' AND status='pending';
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,previous_ends_at,new_ends_at,status,hold_expires_at)
 VALUES(p_permit_id,'extension','stripe',p_quantity,p_mode,p_unit_rate,p_amount,p_previous_ends_at,p_new_ends_at,'pending',p_hold_until) RETURNING id INTO oid;
 RETURN QUERY SELECT oid,sessions;
END $$;

COMMIT;
