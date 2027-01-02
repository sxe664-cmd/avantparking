CREATE TABLE properties (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL,
  created_at TEXT NOT NULL,
  logo BLOB,
  logo_type TEXT,
  cron_finished_at TEXT,
  setup_completed_at TEXT,
  CONSTRAINT properties_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT properties_cron_finished_at_utc CHECK (cron_finished_at IS strftime('%Y-%m-%dT%H:%M:%fZ', cron_finished_at)),
  CONSTRAINT properties_setup_completed_at_utc CHECK (setup_completed_at IS strftime('%Y-%m-%dT%H:%M:%fZ', setup_completed_at)),
  CONSTRAINT properties_logo_check CHECK ((logo IS NULL AND logo_type IS NULL) OR (logo IS NOT NULL AND logo_type IS NOT NULL AND logo_type IN ('image/png','image/jpeg','image/webp') AND length(logo) <= 262144)),
  CONSTRAINT properties_name_check CHECK (length(trim(name)) BETWEEN 1 AND 160),
  CONSTRAINT properties_slug_check CHECK (slug <> '' AND slug NOT GLOB '*[^a-z0-9-]*' AND slug NOT GLOB '-*' AND slug NOT GLOB '*-' AND slug NOT GLOB '*--*'),
  CONSTRAINT properties_slug_length_check CHECK (length(slug) BETWEEN 1 AND 63),
  CONSTRAINT properties_slug_reserved_check CHECK ((slug NOT IN ('staff', 'api', 'p', 'privacy', 'terms', 'refunds', '_next', 'favicon.ico', 'robots.txt', 'sitemap.xml', 'icon', 'apple-icon', 'manifest', 'health', 'healthz', 'ready', 'readyz', 'livez', 'status'))),
  CONSTRAINT properties_slug_key UNIQUE (slug)
) STRICT;
--> statement-breakpoint
CREATE TABLE settings (
  id INTEGER NOT NULL,
  capacity INTEGER NOT NULL,
  hourly_rate_cents INTEGER NOT NULL,
  nightly_rate_cents INTEGER NOT NULL,
  hourly_enabled INTEGER NOT NULL DEFAULT 1,
  overnight_enabled INTEGER NOT NULL DEFAULT 1,
  overnight_durations TEXT NOT NULL DEFAULT '[1,2,3,4,5,7]',
  timezone TEXT NOT NULL,
  reminder_minutes INTEGER NOT NULL DEFAULT 30,
  notify_expiring INTEGER NOT NULL DEFAULT 1,
  notify_expired INTEGER NOT NULL DEFAULT 1,
  property_id INTEGER NOT NULL,
  lot_name TEXT NOT NULL DEFAULT 'Public lot',
  hourly_max_hours INTEGER NOT NULL DEFAULT 12,
  CONSTRAINT settings_pkey PRIMARY KEY (id),
  CONSTRAINT hourly_max_hours_range CHECK (((hourly_max_hours >= 1) AND (hourly_max_hours <= 24))),
  CONSTRAINT settings_capacity_check CHECK (capacity BETWEEN 0 AND 2147483647),
  CONSTRAINT settings_check1 CHECK (json_valid(overnight_durations) AND json_type(overnight_durations)='array' AND overnight_durations NOT GLOB '*[^][0-9,]*' AND overnight_durations NOT GLOB '*[[,]0*' AND (NOT overnight_enabled OR overnight_durations <> '[]')),
  CONSTRAINT settings_check2 CHECK ((id = property_id)),
  CONSTRAINT settings_hourly_rate_cents_check CHECK (hourly_rate_cents BETWEEN 0 AND 2147483647),
  CONSTRAINT settings_lot_name_check CHECK (length(trim(lot_name)) BETWEEN 1 AND 160),
  CONSTRAINT settings_nightly_rate_cents_check CHECK (nightly_rate_cents BETWEEN 0 AND 2147483647),
  CONSTRAINT settings_reminder_minutes_check CHECK (reminder_minutes BETWEEN 0 AND 2147483647),
  CONSTRAINT settings_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT settings_property_id_key UNIQUE (property_id),
  CONSTRAINT settings_hourly_enabled_bool CHECK (hourly_enabled IN (0,1)),
  CONSTRAINT settings_overnight_enabled_bool CHECK (overnight_enabled IN (0,1)),
  CONSTRAINT settings_notify_expiring_bool CHECK (notify_expiring IN (0,1)),
  CONSTRAINT settings_notify_expired_bool CHECK (notify_expired IN (0,1))
) STRICT;
--> statement-breakpoint
CREATE TABLE staff (
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  property_id INTEGER NOT NULL,
  name TEXT,
  CONSTRAINT staff_pkey PRIMARY KEY (user_id),
  CONSTRAINT staff_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT staff_user_id_property_id_key UNIQUE (user_id, property_id)
) STRICT;
--> statement-breakpoint
CREATE TABLE permits (
  id TEXT NOT NULL,
  code TEXT NOT NULL,
  plate TEXT NOT NULL,
  make TEXT NOT NULL,
  email TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  cancelled_at TEXT,
  cancel_reason TEXT,
  property_id INTEGER NOT NULL,
  CONSTRAINT permits_starts_at_utc CHECK (starts_at IS strftime('%Y-%m-%dT%H:%M:%fZ', starts_at)),
  CONSTRAINT permits_ends_at_utc CHECK (ends_at IS strftime('%Y-%m-%dT%H:%M:%fZ', ends_at)),
  CONSTRAINT permits_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT permits_cancelled_at_utc CHECK (cancelled_at IS strftime('%Y-%m-%dT%H:%M:%fZ', cancelled_at)),
  CONSTRAINT permits_pkey PRIMARY KEY (id),
  CONSTRAINT permits_check CHECK ((ends_at > starts_at)),
  CONSTRAINT permits_mode_check CHECK ((mode IN ('hourly', 'overnight'))),
  CONSTRAINT permits_plate_check CHECK (plate <> '' AND plate = upper(plate) AND plate NOT GLOB ('*[' || char(32,9,10,11,12,13) || '-]*')),
  CONSTRAINT permits_source_check CHECK ((source IN ('online', 'manual', 'complimentary'))),
  CONSTRAINT permits_status_check CHECK ((status IN ('pending', 'active', 'cancelled', 'void'))),
  CONSTRAINT permits_created_by_property_id_fkey FOREIGN KEY (created_by, property_id) REFERENCES staff(user_id, property_id),
  CONSTRAINT permits_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT permits_code_key UNIQUE (code),
  CONSTRAINT permits_id_property_id_key UNIQUE (id, property_id)
) STRICT;
--> statement-breakpoint
CREATE TABLE orders (
  id TEXT NOT NULL,
  permit_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  method TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  mode TEXT NOT NULL,
  unit_rate_cents INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  previous_ends_at TEXT,
  new_ends_at TEXT NOT NULL,
  status TEXT NOT NULL,
  hold_expires_at TEXT,
  stripe_session_id TEXT,
  stripe_payment_intent_id TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL,
  last_stripe_check_at TEXT,
  stripe_session_closed_at TEXT,
  property_id INTEGER NOT NULL,
  terms_version TEXT,
  terms_accepted_at TEXT,
  CONSTRAINT orders_previous_ends_at_utc CHECK (previous_ends_at IS strftime('%Y-%m-%dT%H:%M:%fZ', previous_ends_at)),
  CONSTRAINT orders_new_ends_at_utc CHECK (new_ends_at IS strftime('%Y-%m-%dT%H:%M:%fZ', new_ends_at)),
  CONSTRAINT orders_hold_expires_at_utc CHECK (hold_expires_at IS strftime('%Y-%m-%dT%H:%M:%fZ', hold_expires_at)),
  CONSTRAINT orders_paid_at_utc CHECK (paid_at IS strftime('%Y-%m-%dT%H:%M:%fZ', paid_at)),
  CONSTRAINT orders_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT orders_last_stripe_check_at_utc CHECK (last_stripe_check_at IS strftime('%Y-%m-%dT%H:%M:%fZ', last_stripe_check_at)),
  CONSTRAINT orders_stripe_session_closed_at_utc CHECK (stripe_session_closed_at IS strftime('%Y-%m-%dT%H:%M:%fZ', stripe_session_closed_at)),
  CONSTRAINT orders_terms_accepted_at_utc CHECK (terms_accepted_at IS strftime('%Y-%m-%dT%H:%M:%fZ', terms_accepted_at)),
  CONSTRAINT orders_pkey PRIMARY KEY (id),
  CONSTRAINT initial_order_terms CHECK (kind <> 'initial' OR method <> 'stripe' OR (terms_version IS NOT NULL AND length(terms_version) > 0 AND terms_accepted_at IS NOT NULL)),
  CONSTRAINT orders_amount_cents_check CHECK (amount_cents BETWEEN 0 AND 2147483647),
  CONSTRAINT orders_check CHECK (((kind = 'initial') OR ((previous_ends_at IS NOT NULL) AND (new_ends_at > previous_ends_at)))),
  CONSTRAINT orders_kind_check CHECK ((kind IN ('initial', 'extension'))),
  CONSTRAINT orders_method_check CHECK ((method IN ('stripe', 'offline'))),
  CONSTRAINT orders_mode_check CHECK ((mode IN ('hourly', 'overnight'))),
  CONSTRAINT orders_quantity_check CHECK (quantity BETWEEN 1 AND 2147483647),
  CONSTRAINT orders_status_check CHECK ((status IN ('pending', 'paid', 'void', 'refund_due'))),
  CONSTRAINT orders_unit_rate_cents_check CHECK (unit_rate_cents BETWEEN 0 AND 2147483647),
  CONSTRAINT orders_permit_id_property_id_fkey FOREIGN KEY (permit_id, property_id) REFERENCES permits(id, property_id),
  CONSTRAINT orders_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT orders_id_property_id_key UNIQUE (id, property_id),
  CONSTRAINT orders_stripe_session_id_key UNIQUE (stripe_session_id)
) STRICT;
--> statement-breakpoint
CREATE TABLE refunds (
  id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
  stripe_refund_id TEXT,
  reason TEXT NOT NULL,
  staff_id TEXT,
  created_at TEXT NOT NULL,
  stripe_idempotency_key TEXT,
  last_stripe_check_at TEXT,
  property_id INTEGER NOT NULL,
  CONSTRAINT refunds_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT refunds_last_stripe_check_at_utc CHECK (last_stripe_check_at IS strftime('%Y-%m-%dT%H:%M:%fZ', last_stripe_check_at)),
  CONSTRAINT refunds_pkey PRIMARY KEY (id),
  CONSTRAINT refunds_amount_cents_check CHECK (amount_cents BETWEEN 1 AND 2147483647),
  CONSTRAINT refunds_status_check CHECK ((status IN ('pending', 'succeeded', 'failed'))),
  CONSTRAINT refunds_order_id_property_id_fkey FOREIGN KEY (order_id, property_id) REFERENCES orders(id, property_id),
  CONSTRAINT refunds_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT refunds_staff_id_property_id_fkey FOREIGN KEY (staff_id, property_id) REFERENCES staff(user_id, property_id),
  CONSTRAINT refunds_stripe_refund_id_key UNIQUE (stripe_refund_id)
) STRICT;
--> statement-breakpoint
CREATE TABLE notifications (
  id TEXT NOT NULL,
  permit_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  locked_at TEXT,
  last_error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  property_id INTEGER NOT NULL,
  CONSTRAINT notifications_next_attempt_at_utc CHECK (next_attempt_at IS strftime('%Y-%m-%dT%H:%M:%fZ', next_attempt_at)),
  CONSTRAINT notifications_locked_at_utc CHECK (locked_at IS strftime('%Y-%m-%dT%H:%M:%fZ', locked_at)),
  CONSTRAINT notifications_sent_at_utc CHECK (sent_at IS strftime('%Y-%m-%dT%H:%M:%fZ', sent_at)),
  CONSTRAINT notifications_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT notifications_pkey PRIMARY KEY (id),
  CONSTRAINT notifications_attempts_check CHECK (((attempts >= 0) AND (attempts <= 5))),
  CONSTRAINT notifications_kind_check CHECK ((kind IN ('confirmation', 'extension', 'expiring', 'expired'))),
  CONSTRAINT notifications_status_check CHECK ((status IN ('pending', 'sending', 'sent', 'failed'))),
  CONSTRAINT notifications_permit_id_property_id_fkey FOREIGN KEY (permit_id, property_id) REFERENCES permits(id, property_id),
  CONSTRAINT notifications_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT notifications_dedupe_key_key UNIQUE (dedupe_key)
) STRICT;
--> statement-breakpoint
CREATE TABLE audit_events (
  id TEXT NOT NULL,
  permit_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  property_id INTEGER NOT NULL,
  CONSTRAINT audit_events_created_at_utc CHECK (created_at IS strftime('%Y-%m-%dT%H:%M:%fZ', created_at)),
  CONSTRAINT audit_events_pkey PRIMARY KEY (id),
  CONSTRAINT audit_events_subject_check CHECK ((((action IN ('stripe_account_saved', 'settings_saved', 'staff_removed', 'staff_joined', 'staff_restored', 'pay_link_sent')) AND (permit_id IS NULL)) OR ((action NOT IN ('stripe_account_saved', 'settings_saved', 'staff_removed', 'staff_joined', 'staff_restored', 'pay_link_sent')) AND (permit_id IS NOT NULL)))),
  CONSTRAINT audit_events_permit_id_property_id_fkey FOREIGN KEY (permit_id, property_id) REFERENCES permits(id, property_id),
  CONSTRAINT audit_events_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT audit_events_details_json CHECK (json_valid(details) AND json_type(details)='object')
) STRICT;
--> statement-breakpoint
CREATE TABLE stripe_accounts (
  property_id INTEGER NOT NULL,
  secret_key_ciphertext TEXT NOT NULL,
  livemode INTEGER NOT NULL,
  stripe_account_id TEXT,
  charges_enabled INTEGER NOT NULL DEFAULT 0,
  details_reason TEXT,
  webhook_endpoint_id TEXT,
  webhook_secret_ciphertext TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  webhook_url TEXT,
  readiness_checked_at TEXT,
  CONSTRAINT stripe_accounts_updated_at_utc CHECK (updated_at IS strftime('%Y-%m-%dT%H:%M:%fZ', updated_at)),
  CONSTRAINT stripe_accounts_readiness_checked_at_utc CHECK (readiness_checked_at IS strftime('%Y-%m-%dT%H:%M:%fZ', readiness_checked_at)),
  CONSTRAINT stripe_accounts_pkey PRIMARY KEY (property_id),
  CONSTRAINT stripe_accounts_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT stripe_accounts_livemode_bool CHECK (livemode IN (0,1)),
  CONSTRAINT stripe_accounts_charges_enabled_bool CHECK (charges_enabled IN (0,1))
) STRICT;
--> statement-breakpoint
CREATE TABLE incident_alert_limits (
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  last_posted_at TEXT NOT NULL,
  property_id INTEGER NOT NULL,
  delivered_at TEXT,
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT incident_alert_limits_last_posted_at_utc CHECK (last_posted_at IS strftime('%Y-%m-%dT%H:%M:%fZ', last_posted_at)),
  CONSTRAINT incident_alert_limits_delivered_at_utc CHECK (delivered_at IS strftime('%Y-%m-%dT%H:%M:%fZ', delivered_at)),
  CONSTRAINT incident_alert_limits_pkey PRIMARY KEY (property_id, kind, fingerprint),
  CONSTRAINT incident_alert_limits_property_id_fkey FOREIGN KEY (property_id) REFERENCES properties(id),
  CONSTRAINT incident_alert_limits_suppressed_count_range CHECK (suppressed_count BETWEEN 0 AND 2147483647)
) STRICT;
--> statement-breakpoint
CREATE INDEX audit_events_permit_idx ON audit_events (permit_id, created_at);
--> statement-breakpoint
CREATE INDEX notifications_due_idx ON notifications (status, next_attempt_at, locked_at);
--> statement-breakpoint
CREATE INDEX notifications_permit_idx ON notifications (permit_id);
--> statement-breakpoint
CREATE INDEX orders_checkout_recovery ON orders (COALESCE(last_stripe_check_at, created_at), id) WHERE ((method = 'stripe') AND (stripe_session_id IS NOT NULL) AND (status IN ('pending', 'void')) AND (stripe_session_closed_at IS NULL));
--> statement-breakpoint
CREATE INDEX orders_holds_idx ON orders (hold_expires_at, permit_id) WHERE (status = 'pending');
--> statement-breakpoint
CREATE INDEX orders_permit_idx ON orders (permit_id);
--> statement-breakpoint
CREATE INDEX permits_identity_idx ON permits (property_id, plate, email);
--> statement-breakpoint
CREATE INDEX permits_occupancy_idx ON permits (property_id, status, ends_at);
--> statement-breakpoint
CREATE INDEX refunds_order_idx ON refunds (order_id);
--> statement-breakpoint
CREATE UNIQUE INDEX stripe_accounts_account_unique ON stripe_accounts (stripe_account_id) WHERE (stripe_account_id IS NOT NULL);
