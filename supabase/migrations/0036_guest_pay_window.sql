ALTER TABLE settings
  ADD COLUMN IF NOT EXISTS pay_within_minutes integer NOT NULL DEFAULT 30
    CHECK (pay_within_minutes BETWEEN 5 AND 240),
  ADD COLUMN IF NOT EXISTS lot_directions text NOT NULL DEFAULT ''
    CHECK (char_length(lot_directions) <= 500);
