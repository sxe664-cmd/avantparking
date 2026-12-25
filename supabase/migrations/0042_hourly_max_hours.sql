ALTER TABLE public.settings ADD COLUMN hourly_max_hours integer;
UPDATE public.settings SET hourly_max_hours = coalesce((SELECT max(hours) FROM unnest(hourly_durations) AS hours), 1);
ALTER TABLE public.settings ALTER COLUMN hourly_max_hours SET NOT NULL,
  ALTER COLUMN hourly_max_hours SET DEFAULT 12,
  ADD CONSTRAINT hourly_max_hours_range CHECK (hourly_max_hours BETWEEN 1 AND 24),
  DROP COLUMN hourly_durations;
GRANT SELECT (hourly_max_hours), UPDATE (hourly_max_hours) ON public.settings TO parking_app;
