BEGIN;
CREATE TABLE settings (
 id integer PRIMARY KEY CHECK (id=1), property_name text NOT NULL DEFAULT 'Avant Parking',
 capacity integer NOT NULL CHECK(capacity>=0), hourly_rate_cents integer NOT NULL CHECK(hourly_rate_cents>=0),
 nightly_rate_cents integer NOT NULL CHECK(nightly_rate_cents>=0), hourly_enabled boolean NOT NULL DEFAULT true,
 overnight_enabled boolean NOT NULL DEFAULT true, hourly_durations integer[] NOT NULL CHECK((NOT hourly_enabled OR cardinality(hourly_durations)>0) AND 0<ALL(hourly_durations)),
 overnight_durations integer[] NOT NULL CHECK((NOT overnight_enabled OR cardinality(overnight_durations)>0) AND 0<ALL(overnight_durations)),
 checkout_time time NOT NULL CHECK(checkout_time BETWEEN '06:00' AND '23:59'), timezone text NOT NULL,
 reminder_minutes integer NOT NULL CHECK(reminder_minutes>=0), notify_expiring boolean NOT NULL DEFAULT true,
 notify_expired boolean NOT NULL DEFAULT true
);
INSERT INTO settings(id,capacity,hourly_rate_cents,nightly_rate_cents,hourly_durations,overnight_durations,checkout_time,timezone,reminder_minutes)
 VALUES(1,20,300,2000,ARRAY[1,2,4,8,12],ARRAY[1,2,3,4,5,7],'11:00','America/New_York',30);
CREATE TABLE staff(user_id uuid PRIMARY KEY, email text NOT NULL);
DO $$ BEGIN
 IF to_regclass('auth.users') IS NOT NULL THEN
  ALTER TABLE staff ADD CONSTRAINT staff_user_id_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id);
 END IF;
END $$;
CREATE TABLE permits (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE DEFAULT upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)),
 room text NOT NULL, plate text NOT NULL CHECK(plate<>'' AND plate=upper(plate) AND plate !~ '[[:space:]-]'),
 make text NOT NULL, color text NOT NULL, email text NOT NULL,
 mode text NOT NULL CHECK(mode IN ('hourly','overnight')), status text NOT NULL CHECK(status IN ('pending','active','cancelled','void')),
 source text NOT NULL CHECK(source IN ('online','manual','complimentary')), starts_at timestamptz NOT NULL,
 ends_at timestamptz NOT NULL CHECK(ends_at>starts_at), created_by uuid REFERENCES staff(user_id),
 created_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz, cancel_reason text
);
CREATE TABLE orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), permit_id uuid NOT NULL REFERENCES permits(id),
 kind text NOT NULL CHECK(kind IN ('initial','extension')), method text NOT NULL CHECK(method IN ('stripe','offline')),
 quantity integer NOT NULL CHECK(quantity>0), mode text NOT NULL CHECK(mode IN ('hourly','overnight')),
 unit_rate_cents integer NOT NULL CHECK(unit_rate_cents>=0), amount_cents integer NOT NULL CHECK(amount_cents>=0),
 previous_ends_at timestamptz, new_ends_at timestamptz NOT NULL,
 status text NOT NULL CHECK(status IN ('pending','paid','void','refund_due')), hold_expires_at timestamptz,
 stripe_session_id text UNIQUE, stripe_payment_intent_id text, paid_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(kind='initial' OR (previous_ends_at IS NOT NULL AND new_ends_at>previous_ends_at))
);
CREATE TABLE refunds (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders(id), amount_cents integer NOT NULL CHECK(amount_cents>0),
 status text NOT NULL CHECK(status IN ('pending','succeeded','failed')), stripe_refund_id text UNIQUE,
 reason text NOT NULL, staff_id uuid REFERENCES staff(user_id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), permit_id uuid NOT NULL REFERENCES permits(id), actor text NOT NULL,
 action text NOT NULL, details jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE notifications (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), permit_id uuid NOT NULL REFERENCES permits(id),
 kind text NOT NULL CHECK(kind IN ('confirmation','extension','expiring','expired')), dedupe_key text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), next_attempt_at timestamptz NOT NULL DEFAULT now(),
 locked_at timestamptz, last_error text, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX permits_occupancy_idx ON permits(status,ends_at);
CREATE INDEX permits_identity_idx ON permits(plate,email);
CREATE INDEX orders_permit_idx ON orders(permit_id);
CREATE INDEX orders_holds_idx ON orders(hold_expires_at,permit_id) WHERE status='pending';
CREATE INDEX refunds_order_idx ON refunds(order_id);
CREATE INDEX audit_events_permit_idx ON audit_events(permit_id,created_at);
CREATE INDEX notifications_due_idx ON notifications(status,next_attempt_at,locked_at);
CREATE INDEX notifications_permit_idx ON notifications(permit_id);

CREATE FUNCTION permit_occupies(p_permit_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
 SELECT EXISTS(
  SELECT 1 FROM permits p WHERE p.id=p_permit_id AND (
   (p.status='active' AND p.ends_at>now()) OR EXISTS(
    SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending' AND o.hold_expires_at>now()
    AND (p.status='pending' OR o.kind='extension')
   )
  )
 )
$$;

CREATE FUNCTION occupied_count() RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
 SELECT count(*)::integer FROM permits p WHERE permit_occupies(p.id)
$$;

CREATE FUNCTION reserve_permit(p_room text,p_plate text,p_make text,p_color text,p_email text,p_mode text,p_quantity integer,p_unit_rate integer,p_amount integer,p_starts_at timestamptz,p_ends_at timestamptz,p_hold_until timestamptz)
RETURNS TABLE(permit_id uuid,order_id uuid,replaced_session_ids text[]) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE cap integer; used integer; pid uuid; oid uuid; sessions text[];
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
 SELECT coalesce(array_agg(o.stripe_session_id) FILTER(WHERE o.stripe_session_id IS NOT NULL),'{}') INTO sessions
 FROM orders o JOIN permits p ON p.id=o.permit_id WHERE p.plate=p_plate AND p.email=p_email AND p.status='pending' AND o.status='pending';
 UPDATE orders o SET status='void' FROM permits p WHERE p.id=o.permit_id AND p.plate=p_plate AND p.email=p_email AND p.status='pending' AND o.status='pending';
 UPDATE permits SET status='void' WHERE plate=p_plate AND email=p_email AND status='pending';
 used:=occupied_count();
 IF used>=cap THEN RAISE EXCEPTION 'capacity_full'; END IF;
 INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at)
 VALUES(p_room,p_plate,p_make,p_color,p_email,p_mode,'pending','online',p_starts_at,p_ends_at) RETURNING id INTO pid;
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,hold_expires_at)
 VALUES(pid,'initial','stripe',p_quantity,p_mode,p_unit_rate,p_amount,p_ends_at,'pending',p_hold_until) RETURNING id INTO oid;
 RETURN QUERY SELECT pid,oid,sessions;
END $$;

CREATE FUNCTION reserve_extension(p_permit_id uuid,p_quantity integer,p_mode text,p_unit_rate integer,p_amount integer,p_previous_ends_at timestamptz,p_new_ends_at timestamptz,p_hold_until timestamptz)
RETURNS TABLE(order_id uuid,replaced_session_ids text[]) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits; oid uuid; sessions text[];
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO p FROM permits WHERE id=p_permit_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF p.status<>'active' OR p.ends_at<=now() THEN RAISE EXCEPTION 'not_extendable'; END IF;
 IF p.ends_at IS DISTINCT FROM p_previous_ends_at THEN RAISE EXCEPTION 'stale_quote'; END IF;
 SELECT coalesce(array_agg(stripe_session_id) FILTER(WHERE stripe_session_id IS NOT NULL),'{}') INTO sessions FROM orders
 WHERE permit_id=p_permit_id AND kind='extension' AND status='pending';
 UPDATE orders SET status='void' WHERE permit_id=p_permit_id AND kind='extension' AND status='pending';
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,previous_ends_at,new_ends_at,status,hold_expires_at)
 VALUES(p_permit_id,'extension','stripe',p_quantity,p_mode,p_unit_rate,p_amount,p_previous_ends_at,p_new_ends_at,'pending',p_hold_until) RETURNING id INTO oid;
 RETURN QUERY SELECT oid,sessions;
END $$;

CREATE FUNCTION settle_order(p_order_id uuid,p_stripe_session_id text,p_payment_intent_id text,p_amount_cents integer)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders; p permits; cap integer; used integer; occupies boolean; result text;
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF o.method<>'stripe' OR o.amount_cents IS DISTINCT FROM p_amount_cents OR o.stripe_session_id IS NULL OR o.stripe_session_id IS DISTINCT FROM p_stripe_session_id THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 IF o.status='paid' THEN RETURN 'already_settled'; END IF;
 IF o.status='refund_due' THEN RETURN 'refund_due'; END IF;
 SELECT * INTO p FROM permits WHERE id=o.permit_id FOR UPDATE;
 occupies:=permit_occupies(p.id);
 used:=occupied_count();
 IF p.status='cancelled' OR (NOT occupies AND used>=cap) THEN
  UPDATE orders SET status='refund_due',stripe_payment_intent_id=p_payment_intent_id,paid_at=now() WHERE id=o.id;
  RETURN 'refund_due';
 END IF;
 IF o.kind='initial' THEN
  UPDATE permits SET status='active' WHERE id=p.id;
  result:='activated';
 ELSE
  UPDATE permits SET status='active',ends_at=CASE WHEN ends_at=o.previous_ends_at THEN o.new_ends_at ELSE ends_at+(o.new_ends_at-o.previous_ends_at) END WHERE id=p.id;
  result:='extended';
 END IF;
 UPDATE orders SET status='paid',paid_at=now(),stripe_payment_intent_id=p_payment_intent_id WHERE id=o.id;
 INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES(p.id,CASE WHEN o.kind='initial' THEN 'confirmation' ELSE 'extension' END,CASE WHEN o.kind='initial' THEN 'confirmation:' ELSE 'extension:' END||o.id) ON CONFLICT(dedupe_key) DO NOTHING;
 RETURN result;
END $$;

CREATE FUNCTION void_order(p_order_id uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders;
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF o.status='pending' THEN
  UPDATE orders SET status='void' WHERE id=o.id;
  IF o.kind='initial' THEN UPDATE permits SET status='void' WHERE id=o.permit_id AND status='pending'; END IF;
 END IF;
END $$;

CREATE FUNCTION create_staff_permit(p_room text,p_plate text,p_make text,p_color text,p_email text,p_mode text,p_source text,p_quantity integer,p_unit_rate integer,p_starts_at timestamptz,p_ends_at timestamptz,p_amount_cents integer,p_staff_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE cap integer; used integer; pid uuid;
BEGIN
 SELECT capacity INTO cap FROM settings WHERE id=1 FOR UPDATE;
 IF p_source NOT IN ('manual','complimentary') OR (p_source='complimentary' AND p_amount_cents<>0) THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 used:=occupied_count();
 IF used>=cap THEN RAISE EXCEPTION 'capacity_full'; END IF;
 INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at,created_by)
 VALUES(p_room,p_plate,p_make,p_color,p_email,p_mode,'active',p_source,p_starts_at,p_ends_at,p_staff_id) RETURNING id INTO pid;
 INSERT INTO orders(permit_id,kind,method,quantity,mode,unit_rate_cents,amount_cents,new_ends_at,status,paid_at)
 VALUES(pid,'initial','offline',p_quantity,p_mode,p_unit_rate,p_amount_cents,p_ends_at,'paid',now());
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(pid,p_staff_id::text,p_source||'_create',jsonb_build_object('amount_cents',p_amount_cents));
 RETURN pid;
END $$;

CREATE FUNCTION staff_extend(p_permit_id uuid,p_new_ends_at timestamptz,p_expected_ends_at timestamptz,p_amount_cents integer,p_staff_id uuid,p_note text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits; cap integer; used integer;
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
  VALUES(p.id,'extension','offline',1,p.mode,p_amount_cents,p_amount_cents,p.ends_at,p_new_ends_at,'paid',now());
 END IF;
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(p.id,p_staff_id::text,'staff_extension',jsonb_build_object('note',p_note,'amount_cents',p_amount_cents,'previous_ends_at',p.ends_at,'new_ends_at',p_new_ends_at));
END $$;

CREATE FUNCTION cancel_permit(p_permit_id uuid,p_reason text,p_staff_id uuid) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE p permits;
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO p FROM permits WHERE id=p_permit_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF p.status='cancelled' THEN RETURN; END IF;
 UPDATE permits SET status='cancelled',cancelled_at=now(),cancel_reason=p_reason WHERE id=p.id;
 UPDATE orders SET status='void' WHERE permit_id=p.id AND status='pending';
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(p.id,p_staff_id::text,'cancel',jsonb_build_object('reason',p_reason));
END $$;

CREATE FUNCTION request_refund(p_order_id uuid,p_amount_cents integer,p_reason text,p_staff_id uuid) RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders; used bigint; rid uuid;
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 SELECT coalesce(sum(amount_cents),0) INTO used FROM refunds WHERE order_id=o.id AND status IN ('pending','succeeded');
 IF o.status NOT IN ('paid','refund_due') OR p_amount_cents IS NULL OR p_amount_cents<=0 OR used+p_amount_cents>o.amount_cents THEN RAISE EXCEPTION 'over_refund'; END IF;
 INSERT INTO refunds(order_id,amount_cents,status,reason,staff_id) VALUES(o.id,p_amount_cents,'pending',p_reason,p_staff_id) RETURNING id INTO rid;
 INSERT INTO audit_events(permit_id,actor,action,details) VALUES(o.permit_id,coalesce(p_staff_id::text,'system'),'refund',jsonb_build_object('refund_id',rid,'amount_cents',p_amount_cents,'reason',p_reason));
 RETURN rid;
END $$;
CREATE FUNCTION ensure_auto_refund(p_order_id uuid) RETURNS refunds
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE o orders; r refunds; rid uuid; refund_reason constant text:='Late payment could not be applied';
BEGIN
 PERFORM 1 FROM settings WHERE id=1 FOR UPDATE;
 SELECT * INTO o FROM orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 IF o.status<>'refund_due' THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 SELECT * INTO r FROM refunds WHERE order_id=o.id AND staff_id IS NULL AND reason=refund_reason;
 IF NOT FOUND THEN
  rid:=request_refund(o.id,o.amount_cents,refund_reason,NULL);
  SELECT * INTO r FROM refunds WHERE id=rid;
 END IF;
 RETURN r;
END $$;

CREATE FUNCTION finish_refund(p_refund_id uuid,p_status text,p_stripe_refund_id text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE oid uuid;
BEGIN
 SELECT order_id INTO oid FROM refunds WHERE id=p_refund_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
 PERFORM 1 FROM orders WHERE id=oid FOR UPDATE;
 IF p_status NOT IN ('succeeded','failed') THEN RAISE EXCEPTION 'settlement_mismatch'; END IF;
 UPDATE refunds SET status=p_status,stripe_refund_id=p_stripe_refund_id WHERE id=p_refund_id AND status='pending';
END $$;

CREATE FUNCTION enqueue_due_notifications() RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE s settings;
BEGIN
 SELECT * INTO s FROM settings WHERE id=1 FOR UPDATE;
 UPDATE orders SET status='void' WHERE status='pending' AND hold_expires_at<=now();
 UPDATE permits p SET status='void' WHERE p.status='pending' AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.permit_id=p.id AND o.status='pending' AND o.hold_expires_at>now());
 INSERT INTO notifications(permit_id,kind,dedupe_key)
 SELECT id,'expiring','expiring:'||id||':'||extract(epoch FROM ends_at)::text FROM permits
 WHERE s.notify_expiring AND status='active' AND ends_at>now() AND ends_at<=now()+make_interval(mins=>s.reminder_minutes)
 ON CONFLICT(dedupe_key) DO NOTHING;
 INSERT INTO notifications(permit_id,kind,dedupe_key)
 SELECT id,'expired','expired:'||id||':'||extract(epoch FROM ends_at)::text FROM permits
 WHERE s.notify_expired AND status='active' AND ends_at<=now() AND ends_at>now()-interval '24 hours'
 ON CONFLICT(dedupe_key) DO NOTHING;
END $$;
CREATE FUNCTION claim_notifications(p_limit integer) RETURNS SETOF notifications LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
 UPDATE notifications SET status='failed',locked_at=NULL WHERE attempts>=5 AND
 (status='pending' OR (status='sending' AND locked_at<now()-interval '10 minutes'));
 RETURN QUERY WITH due AS (
 SELECT id FROM notifications WHERE attempts<5 AND ((status='pending' AND next_attempt_at<=now()) OR (status='sending' AND locked_at<now()-interval '10 minutes'))
 ORDER BY next_attempt_at,id LIMIT greatest(p_limit,0) FOR UPDATE SKIP LOCKED
 ) UPDATE notifications n SET status='sending',attempts=n.attempts+1,locked_at=now() FROM due WHERE n.id=due.id RETURNING n.*;
END $$;
CREATE FUNCTION finish_notification(p_id uuid,p_ok boolean,p_error text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
 UPDATE notifications SET status=CASE WHEN p_ok THEN 'sent' WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
 sent_at=CASE WHEN p_ok THEN now() ELSE NULL END,last_error=p_error,locked_at=NULL,
 next_attempt_at=now()+make_interval(mins=>CASE attempts WHEN 1 THEN 1 WHEN 2 THEN 5 WHEN 3 THEN 15 ELSE 60 END)
 WHERE id=p_id AND status='sending';
 IF NOT FOUND AND NOT EXISTS(SELECT 1 FROM notifications WHERE id=p_id) THEN RAISE EXCEPTION 'not_found'; END IF;
END $$;

DO $$ DECLARE t text; r text; f record;
BEGIN
 FOREACH t IN ARRAY ARRAY['settings','staff','permits','orders','refunds','audit_events','notifications'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC',t);
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I',t,r); END IF;
  END LOOP;
 END LOOP;
 FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname=ANY(ARRAY['permit_occupies','occupied_count','ensure_auto_refund','reserve_permit','reserve_extension','settle_order','void_order','create_staff_permit','staff_extend','cancel_permit','request_refund','finish_refund','enqueue_due_notifications','claim_notifications','finish_notification']) LOOP
  EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC',f.signature);
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,r); END IF;
  END LOOP;
 END LOOP;
END $$;
COMMIT;
