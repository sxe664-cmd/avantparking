BEGIN;

ALTER TABLE refunds ADD COLUMN last_stripe_check_at timestamptz;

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
 IF EXISTS (SELECT 1 FROM refunds WHERE order_id=o.id AND status='pending') OR
  (SELECT count(*) FROM refunds WHERE order_id=o.id AND status='failed'
    AND staff_id IS NULL AND reason=refund_reason)>=3 THEN RETURN NULL; END IF;
 SELECT o.amount_cents-coalesce(sum(amount_cents),0) INTO remaining
 FROM refunds WHERE order_id=o.id AND status='succeeded';
 IF remaining<=0 THEN RETURN NULL; END IF;
 rid:=request_refund(o.id,remaining,refund_reason,NULL);
 SELECT * INTO r FROM refunds WHERE id=rid;
 RETURN r;
END $$;

COMMIT;
