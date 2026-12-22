ALTER TABLE public.properties ADD COLUMN setup_completed_at timestamptz;
UPDATE public.properties SET setup_completed_at=now()
WHERE EXISTS (SELECT 1 FROM public.settings WHERE settings.property_id=properties.id);

GRANT UPDATE (setup_completed_at) ON public.properties TO parking_app;
