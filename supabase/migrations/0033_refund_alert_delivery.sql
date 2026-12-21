-- A refund's terminal failure is itself a durable alert obligation.
ALTER TABLE incident_alert_limits ADD COLUMN delivered_at timestamptz;
UPDATE incident_alert_limits SET delivered_at=last_posted_at
WHERE kind='refund_failed' AND last_posted_at>to_timestamp(0);

-- Historical failures already covered by a later successful refund need no alert.
INSERT INTO incident_alert_limits(property_id,kind,fingerprint,last_posted_at,delivered_at)
SELECT r.property_id,'refund_failed',format('[%s,"refund_failed","%s"]%s',r.property_id,r.id,channel.suffix),now(),now()
FROM refunds r CROSS JOIN (VALUES (''),(':email')) channel(suffix)
WHERE r.status='failed' AND r.amount_cents<=(
  SELECT coalesce(sum(replacement.amount_cents),0) FROM refunds replacement
  WHERE replacement.order_id=r.order_id AND replacement.status='succeeded' AND replacement.created_at>=r.created_at
)
ON CONFLICT(property_id,kind,fingerprint) DO UPDATE SET delivered_at=excluded.delivered_at;

DROP FUNCTION record_external_refund(text,text,integer,text,timestamptz);
DROP FUNCTION finish_refund(uuid,text,text);

CREATE FUNCTION finish_refund(p_refund_id uuid,p_status text,p_stripe_refund_id text) RETURNS refunds
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE oid uuid; changed refunds;
BEGIN
 PERFORM require_property_scope();
 SELECT order_id INTO oid FROM refunds WHERE id=p_refund_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 PERFORM 1 FROM orders WHERE id=oid FOR UPDATE;
 IF p_status IS NULL OR p_status NOT IN ('pending','succeeded','failed') THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 UPDATE refunds SET status=p_status,stripe_refund_id=coalesce(p_stripe_refund_id,stripe_refund_id)
 WHERE id=p_refund_id
   AND (stripe_refund_id IS NULL OR stripe_refund_id=p_stripe_refund_id)
   AND (status='pending' OR (status='succeeded' AND p_status='failed' AND stripe_refund_id IS NOT NULL))
 RETURNING * INTO changed;
 RETURN changed;
END $$;

CREATE FUNCTION record_external_refund(p_payment_intent text,p_refund_id text,p_amount integer,p_status text,p_created timestamptz)
RETURNS refunds LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE oid uuid; rid uuid;
BEGIN
 PERFORM require_property_scope();
 SELECT id INTO oid FROM orders WHERE stripe_payment_intent_id=p_payment_intent AND method='stripe' FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF p_amount IS NULL OR p_amount<=0 OR p_status IS NULL OR p_status NOT IN ('pending','succeeded','failed') THEN
  RAISE EXCEPTION 'settlement_mismatch';
 END IF;
 SELECT id INTO rid FROM refunds WHERE stripe_refund_id=p_refund_id;
 IF NOT FOUND THEN
  INSERT INTO refunds(order_id,amount_cents,status,stripe_refund_id,reason,staff_id,created_at)
   VALUES(oid,p_amount,'pending',p_refund_id,'Refunded in Stripe',NULL,coalesce(p_created,now())) RETURNING id INTO rid;
 END IF;
 RETURN finish_refund(rid,p_status,p_refund_id);
END $$;

REVOKE ALL ON FUNCTION finish_refund(uuid,text,text),record_external_refund(text,text,integer,text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION finish_refund(uuid,text,text),record_external_refund(text,text,integer,text,timestamptz) TO parking_app;
