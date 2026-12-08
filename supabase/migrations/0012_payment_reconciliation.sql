BEGIN;
ALTER TABLE orders ADD COLUMN last_stripe_check_at timestamptz;
ALTER TABLE orders ADD COLUMN stripe_session_closed_at timestamptz;
CREATE INDEX orders_checkout_recovery ON orders(coalesce(last_stripe_check_at,created_at),id)
 WHERE method='stripe' AND stripe_session_id IS NOT NULL AND status IN ('pending','void') AND stripe_session_closed_at IS NULL;

CREATE FUNCTION record_external_refund(p_payment_intent text,p_refund_id text,p_amount integer,p_status text,p_created timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE oid uuid; rid uuid;
BEGIN
 SELECT id INTO oid FROM orders WHERE stripe_payment_intent_id=p_payment_intent AND method='stripe' FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 IF p_amount IS NULL OR p_amount<=0 OR p_status IS NULL OR p_status NOT IN ('pending','succeeded','failed') THEN
  RAISE EXCEPTION 'settlement_mismatch';
 END IF;
 SELECT id INTO rid FROM refunds WHERE stripe_refund_id=p_refund_id;
 IF NOT FOUND THEN
  INSERT INTO refunds(order_id,amount_cents,status,stripe_refund_id,reason,staff_id,created_at)
   VALUES(oid,p_amount,'pending',p_refund_id,'Refunded in Stripe',NULL,coalesce(p_created,now())) RETURNING id INTO rid;
 END IF;
 PERFORM finish_refund(rid,p_status,p_refund_id);
END $$;
REVOKE EXECUTE ON FUNCTION public.record_external_refund(text,text,integer,text,timestamptz) FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
  EXECUTE format('REVOKE EXECUTE ON FUNCTION public.record_external_refund(text,text,integer,text,timestamptz) FROM %I',role_name);
 END LOOP;
END $$;
COMMIT;
