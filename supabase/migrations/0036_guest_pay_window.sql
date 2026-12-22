ALTER TABLE settings
  ADD COLUMN IF NOT EXISTS lot_directions text NOT NULL DEFAULT ''
    CHECK (char_length(lot_directions) <= 500);
