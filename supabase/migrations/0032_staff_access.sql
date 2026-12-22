ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_subject_check;
ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_subject_check CHECK (
 (action IN ('stripe_account_saved','settings_saved','email_account_saved','staff_removed','staff_joined','staff_restored') AND permit_id IS NULL)
 OR (action NOT IN ('stripe_account_saved','settings_saved','email_account_saved','staff_removed','staff_joined','staff_restored') AND permit_id IS NOT NULL));

CREATE FUNCTION public.change_staff_access(target uuid, actor_id uuid, restore boolean) RETURNS void
LANGUAGE plpgsql SET search_path TO 'public' AS $$
DECLARE member staff%ROWTYPE;
BEGIN
  PERFORM public.require_property_scope();
  PERFORM 1 FROM properties WHERE id=current_property_id() FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM staff WHERE user_id=actor_id AND removed_at IS NULL) THEN
    RAISE EXCEPTION 'staff_access_denied';
  END IF;
  SELECT * INTO member FROM staff WHERE user_id=target FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT restore AND target=actor_id THEN RAISE EXCEPTION 'self_removal'; END IF;
  IF restore = (member.removed_at IS NULL) THEN RETURN; END IF;
  IF NOT restore AND (SELECT count(*) FROM staff WHERE removed_at IS NULL)<=1 THEN
    RAISE EXCEPTION 'last_staff';
  END IF;
  UPDATE staff SET removed_at=CASE WHEN restore THEN NULL ELSE now() END WHERE user_id=target;
  INSERT INTO audit_events(permit_id,actor,action,details)
    VALUES(NULL,actor_id::text,CASE WHEN restore THEN 'staff_restored' ELSE 'staff_removed' END,
      jsonb_build_object('userId',member.user_id,'email',member.email));
END $$;
REVOKE ALL ON FUNCTION public.change_staff_access(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.change_staff_access(uuid,uuid,boolean) TO parking_app;
