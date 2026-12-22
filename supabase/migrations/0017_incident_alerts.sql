-- Atomic shared repeat limit, independent of migration 0016.
CREATE TABLE incident_alert_limits (
  property text NOT NULL,
  kind text NOT NULL,
  fingerprint text NOT NULL,
  last_posted_at timestamptz NOT NULL,
  PRIMARY KEY(property,kind,fingerprint)
);
ALTER TABLE incident_alert_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE incident_alert_limits FROM PUBLIC, anon, authenticated;
