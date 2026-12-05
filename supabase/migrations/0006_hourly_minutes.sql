BEGIN;

UPDATE orders SET quantity=CASE
 WHEN kind='extension' AND method='offline' AND status='paid'
 THEN greatest(1,ceil(extract(epoch FROM new_ends_at-previous_ends_at)/60)::integer)
 ELSE quantity*60
END WHERE mode='hourly';

CREATE OR REPLACE FUNCTION staff_extend(p_permit_id uuid,p_new_ends_at timestamptz,p_expected_ends_at timestamptz,p_amount_cents integer,p_staff_id uuid,p_note text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits; cap integer; hourly_rate integer; used integer; oid uuid;
BEGIN
 SELECT capacity,hourly_rate_cents INTO cap,hourly_rate FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO p FROM permits WHERE id=p_permit_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF p.status<>'active' OR p_new_ends_at<=p.ends_at OR p_amount_cents<0 THEN RAISE EXCEPTION 'not_extendable'; END IF;
 IF p.ends_at IS DISTINCT FROM p_expected_ends_at THEN RAISE EXCEPTION 'stale_quote'; END IF;
 IF NOT permit_occupies(p.id) THEN
  used:=occupied_count();
  IF used>=cap THEN RAISE EXCEPTION 'capacity_full'; END IF;
 END IF;
 UPDATE permits SET ends_at=p_new_ends_at WHERE id=p.id;
 IF p_amount_cents>0 THEN
  INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,previous_ends_at,new_ends_at,status,paid_at)
  VALUES(p.id,'extension','offline',
   CASE WHEN p.mode='hourly' THEN greatest(1,ceil(extract(epoch FROM p_new_ends_at-p.ends_at)/60)::integer) ELSE 1 END,
   p.mode,CASE WHEN p.mode='hourly' THEN hourly_rate ELSE p_amount_cents END,
   p_amount_cents,p.ends_at,p_new_ends_at,'paid',now()) RETURNING id INTO oid;
 END IF;
 INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES(p.id,'extension',
  CASE WHEN oid IS NOT NULL THEN 'extension:'||oid ELSE 'extension:staff:'||p.id||':'||extract(epoch FROM p_new_ends_at)::text END)
 ON CONFLICT(dedupe_key) DO NOTHING;
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(p.id,p_staff_id::text,'staff_extension',jsonb_build_object('note',p_note,'amount_cents',p_amount_cents,'previous_ends_at',p.ends_at,'new_ends_at',p_new_ends_at));
END $$;

COMMIT;
