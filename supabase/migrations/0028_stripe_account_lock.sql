DROP TRIGGER stripe_account_switch ON public.stripe_accounts;
DROP FUNCTION public.guard_stripe_account_switch();

CREATE FUNCTION public.guard_stripe_account_switch() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.stripe_account_id IS NOT NULL AND OLD.stripe_account_id IS DISTINCT FROM NEW.stripe_account_id THEN
    PERFORM 1 FROM public.settings WHERE property_id=NEW.property_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.orders WHERE property_id=NEW.property_id AND method='stripe') THEN
      RAISE EXCEPTION 'stripe_account_locked';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_stripe_account_switch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_stripe_account_switch() TO parking_app;
CREATE TRIGGER stripe_account_switch BEFORE UPDATE ON public.stripe_accounts
FOR EACH ROW EXECUTE FUNCTION public.guard_stripe_account_switch();
