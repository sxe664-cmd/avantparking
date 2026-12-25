-- Removing a staff member deletes their staff row and login. Permits and refunds they made keep their records; only the link clears.
ALTER TABLE public.permits DROP CONSTRAINT permits_created_by_property_id_fkey,
  ADD FOREIGN KEY (created_by, property_id) REFERENCES public.staff (user_id, property_id) ON DELETE SET NULL (created_by);
ALTER TABLE public.refunds DROP CONSTRAINT refunds_staff_id_property_id_fkey,
  ADD FOREIGN KEY (staff_id, property_id) REFERENCES public.staff (user_id, property_id) ON DELETE SET NULL (staff_id);
DROP FUNCTION public.change_staff_access(uuid, uuid, boolean);
ALTER TABLE public.staff DROP COLUMN removed_at;
