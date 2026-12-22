BEGIN;

-- Row level security checks a row's own property, but a foreign key check ignores it. Each link between
-- property rows includes property_id, so a row can only point at a row of the same property.
ALTER TABLE public.permits ADD UNIQUE (id, property_id);
ALTER TABLE public.orders ADD UNIQUE (id, property_id);
ALTER TABLE public.staff ADD UNIQUE (user_id, property_id);

ALTER TABLE public.orders DROP CONSTRAINT orders_permit_id_fkey,
  ADD FOREIGN KEY (permit_id, property_id) REFERENCES public.permits (id, property_id);
ALTER TABLE public.audit_events DROP CONSTRAINT audit_events_permit_id_fkey,
  ADD FOREIGN KEY (permit_id, property_id) REFERENCES public.permits (id, property_id);
ALTER TABLE public.notifications DROP CONSTRAINT notifications_permit_id_fkey,
  ADD FOREIGN KEY (permit_id, property_id) REFERENCES public.permits (id, property_id);
ALTER TABLE public.refunds DROP CONSTRAINT refunds_order_id_fkey,
  ADD FOREIGN KEY (order_id, property_id) REFERENCES public.orders (id, property_id);
-- created_by and staff_id may be null (guest bookings, automatic refunds); a null skips the check as before.
ALTER TABLE public.permits DROP CONSTRAINT permits_created_by_fkey,
  ADD FOREIGN KEY (created_by, property_id) REFERENCES public.staff (user_id, property_id);
ALTER TABLE public.refunds DROP CONSTRAINT refunds_staff_id_fkey,
  ADD FOREIGN KEY (staff_id, property_id) REFERENCES public.staff (user_id, property_id);

COMMIT;
