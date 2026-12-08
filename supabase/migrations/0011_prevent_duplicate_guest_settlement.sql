BEGIN;

CREATE OR REPLACE FUNCTION settle_order(p_order_id uuid,p_stripe_session_id text,p_payment_intent_id text,p_amount_cents integer)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders; p permits; cap integer; used integer; occupies boolean; result text; applied_end timestamptz;
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF o.method<>'stripe' OR o.amount_cents IS DISTINCT FROM p_amount_cents OR o.stripe_session_id IS NULL OR o.stripe_session_id IS DISTINCT FROM p_stripe_session_id THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 IF o.status='paid' THEN RETURN 'already_settled'; END IF;
 IF o.status='refund_due' THEN RETURN 'refund_due'; END IF;
 SELECT * INTO p FROM permits WHERE id=o.permit_id FOR UPDATE;
 applied_end:=CASE WHEN o.kind='initial' THEN p.ends_at
  WHEN p.ends_at=o.previous_ends_at THEN o.new_ends_at
  ELSE p.ends_at+(o.new_ends_at-o.previous_ends_at) END;
 occupies:=permit_occupies(p.id);
 used:=occupied_count();
 IF p.status='cancelled' OR applied_end<=now() OR (NOT occupies AND used>=cap)
  OR (o.kind='initial' AND EXISTS (
   SELECT 1 FROM permits other WHERE other.id<>p.id AND other.plate=p.plate
    AND lower(other.email)=lower(p.email) AND other.status='active' AND other.ends_at>now()
  )) THEN
  UPDATE orders SET status='refund_due',stripe_payment_intent_id=p_payment_intent_id,paid_at=now() WHERE id=o.id;
  RETURN 'refund_due';
 END IF;
 IF o.kind='initial' THEN
  UPDATE permits SET status='active' WHERE id=p.id;
  result:='activated';
 ELSE
  UPDATE permits SET status='active',ends_at=applied_end WHERE id=p.id;
  result:='extended';
 END IF;
 UPDATE orders SET status='paid',paid_at=now(),stripe_payment_intent_id=p_payment_intent_id WHERE id=o.id;
 INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES(p.id,CASE WHEN o.kind='initial' THEN 'confirmation' ELSE 'extension' END,CASE WHEN o.kind='initial' THEN 'confirmation:' ELSE 'extension:' END||o.id) ON CONFLICT(dedupe_key) DO NOTHING;
 RETURN result;
END $$;

REVOKE EXECUTE ON FUNCTION public.settle_order(uuid,text,text,integer) FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
  EXECUTE format('REVOKE EXECUTE ON FUNCTION public.settle_order(uuid,text,text,integer) FROM %I', role_name);
 END LOOP;
END;
$$;

COMMIT;
