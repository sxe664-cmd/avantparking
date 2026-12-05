BEGIN;

CREATE OR REPLACE FUNCTION create_staff_permit(p_room text,p_plate text,p_make text,p_color text,p_email text,p_mode text,p_source text,p_quantity integer,p_unit_rate integer,p_starts_at timestamptz,p_ends_at timestamptz,p_amount_cents integer,p_staff_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE cap integer; used integer; pid uuid; oid uuid;
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
 IF p_source NOT IN ('manual','complimentary') OR (p_source='complimentary' AND p_amount_cents<>0) THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 used:=occupied_count();
 IF used>=cap THEN RAISE EXCEPTION 'capacity_full'; END IF;
 INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at,created_by)
 VALUES(p_room,p_plate,p_make,p_color,p_email,p_mode,'active',p_source,p_starts_at,p_ends_at,p_staff_id) RETURNING id INTO pid;
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at)
 VALUES(pid,'initial','offline',p_quantity,p_mode,p_unit_rate,p_amount_cents,p_ends_at,'paid',now()) RETURNING id INTO oid;
 INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES(pid,'confirmation','confirmation:'||oid) ON CONFLICT(dedupe_key) DO NOTHING;
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(pid,p_staff_id::text,p_source||'_create',jsonb_build_object('amount_cents',p_amount_cents));
 RETURN pid;
END $$;

CREATE OR REPLACE FUNCTION staff_extend(p_permit_id uuid,p_new_ends_at timestamptz,p_expected_ends_at timestamptz,p_amount_cents integer,p_staff_id uuid,p_note text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits; cap integer; used integer; oid uuid;
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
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
  VALUES(p.id,'extension','offline',1,p.mode,p_amount_cents,p_amount_cents,p.ends_at,p_new_ends_at,'paid',now()) RETURNING id INTO oid;
 END IF;
 INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES(p.id,'extension',
  CASE WHEN oid IS NOT NULL THEN 'extension:'||oid ELSE 'extension:staff:'||p.id||':'||extract(epoch FROM p_new_ends_at)::text END)
 ON CONFLICT(dedupe_key) DO NOTHING;
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(p.id,p_staff_id::text,'staff_extension',jsonb_build_object('note',p_note,'amount_cents',p_amount_cents,'previous_ends_at',p.ends_at,'new_ends_at',p_new_ends_at));
END $$;

COMMIT;
