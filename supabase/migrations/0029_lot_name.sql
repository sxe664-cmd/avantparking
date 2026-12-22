ALTER TABLE public.settings ADD COLUMN lot_name text NOT NULL DEFAULT 'Public lot' CHECK (length(btrim(lot_name)) BETWEEN 1 AND 160);
