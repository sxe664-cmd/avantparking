ALTER TABLE public.incident_alert_limits ADD COLUMN suppressed_count integer NOT NULL DEFAULT 0;
