CREATE UNIQUE INDEX stripe_accounts_account_unique ON public.stripe_accounts(stripe_account_id) WHERE stripe_account_id IS NOT NULL;

CREATE FUNCTION public.guard_stripe_account_switch() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.stripe_account_id IS DISTINCT FROM NEW.stripe_account_id THEN
    PERFORM 1 FROM public.settings WHERE property_id=NEW.property_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.orders WHERE property_id=NEW.property_id AND method='stripe'
      AND ((status='pending') OR (stripe_session_id IS NOT NULL AND stripe_session_closed_at IS NULL AND status='void') OR (status='refund_due' AND amount_cents>(SELECT coalesce(sum(amount_cents),0) FROM public.refunds WHERE order_id=orders.id AND status='succeeded'))))
      OR EXISTS (SELECT 1 FROM public.refunds WHERE property_id=NEW.property_id AND status='pending') THEN
      RAISE EXCEPTION 'stripe_account_busy';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_stripe_account_switch() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER stripe_account_switch BEFORE UPDATE ON public.stripe_accounts
FOR EACH ROW EXECUTE FUNCTION public.guard_stripe_account_switch();

GRANT EXECUTE ON FUNCTION public.guard_stripe_account_switch() TO parking_app;
