BEGIN;

-- properties.name is the only property name. Property 1 was named Sense28 in 0016, so the old
-- app-wide name ("Avant Parking" on existing installs) is dropped, not copied.
ALTER TABLE public.settings DROP COLUMN property_name;
ALTER TABLE public.properties ADD CHECK (length(btrim(name)) BETWEEN 1 AND 160);
-- Staff save the name and timezone with the rest of their settings.
GRANT UPDATE (name, timezone) ON public.properties TO parking_app;

COMMIT;
