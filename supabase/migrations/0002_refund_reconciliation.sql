BEGIN;

ALTER TABLE refunds ADD COLUMN stripe_idempotency_key text;

-- Preserve the exact request for any automatic refund interrupted before its Stripe ID was saved.
UPDATE refunds SET stripe_idempotency_key='auto-refund:'||order_id
WHERE status='pending' AND stripe_refund_id IS NULL AND staff_id IS NULL
  AND reason='Late payment could not be applied';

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
 IF p.status='cancelled' OR applied_end<=now() OR (NOT occupies AND used>=cap) THEN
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

CREATE OR REPLACE FUNCTION ensure_auto_refund(p_order_id uuid) RETURNS refunds
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders; r refunds; rid uuid; remaining integer; refund_reason constant text:='Late payment could not be applied';
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF o.status<>'refund_due' THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 SELECT * INTO r FROM refunds WHERE order_id=o.id AND staff_id IS NULL AND reason=refund_reason
  AND status='pending' AND stripe_refund_id IS NULL;
 IF FOUND THEN RETURN r; END IF;
 SELECT o.amount_cents-coalesce(sum(amount_cents),0) INTO remaining
 FROM refunds WHERE order_id=o.id AND status IN ('pending','succeeded');
 IF remaining<=0 THEN RETURN NULL; END IF;
 rid:=request_refund(o.id,remaining,refund_reason,NULL);
 SELECT * INTO r FROM refunds WHERE id=rid;
 RETURN r;
END $$;

CREATE OR REPLACE FUNCTION finish_refund(p_refund_id uuid,p_status text,p_stripe_refund_id text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE oid uuid;
BEGIN
 SELECT order_id INTO oid FROM refunds WHERE id=p_refund_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 PERFORM 1 FROM orders WHERE id=oid FOR UPDATE;
 IF p_status IS NULL OR p_status NOT IN ('pending','succeeded','failed') THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 UPDATE refunds SET status=p_status,stripe_refund_id=coalesce(p_stripe_refund_id,stripe_refund_id)
 WHERE id=p_refund_id
   AND (stripe_refund_id IS NULL OR stripe_refund_id=p_stripe_refund_id)
   AND (status='pending' OR (status='succeeded' AND p_status='failed' AND stripe_refund_id IS NOT NULL));
END $$;

COMMIT;
