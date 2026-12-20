BEGIN;

-- Row level security limits the app's role, but Supabase's postgres role bypasses it, so a function run from
-- the SQL editor or an admin script would count and change every property's rows. Each statement that reads
-- or changes a set of rows names the current property itself. Lookups by ID are covered by the foreign keys.
DO $migration$
DECLARE
  change record;
  definition text;
  found integer;
BEGIN
  FOR change IN SELECT * FROM (VALUES
    ('claim_notifications', 'WHERE attempts>=5 AND', 'WHERE property_id=current_property_id() AND attempts>=5 AND', 1),
    ('claim_notifications', 'FROM notifications WHERE attempts<5 AND', 'FROM notifications WHERE property_id=current_property_id() AND attempts<5 AND', 1),
    ('enqueue_due_notifications', 'UPDATE orders SET status=''void'' WHERE status=''pending''', 'UPDATE orders SET status=''void'' WHERE property_id=current_property_id() AND status=''pending''', 1),
    ('enqueue_due_notifications', 'UPDATE permits p SET status=''void'' WHERE p.status=''pending''', 'UPDATE permits p SET status=''void'' WHERE p.property_id=current_property_id() AND p.status=''pending''', 1),
    ('enqueue_due_notifications', 'WHERE s.notify_expiring AND', 'WHERE property_id=current_property_id() AND s.notify_expiring AND', 1),
    ('enqueue_due_notifications', 'WHERE s.notify_expired AND', 'WHERE property_id=current_property_id() AND s.notify_expired AND', 1),
    ('occupied_count', 'WHERE permit_occupies(p.id)', 'WHERE p.property_id=current_property_id() AND permit_occupies(p.id)', 1),
    ('reserve_permit', 'FROM permits WHERE plate=p_plate', 'FROM permits WHERE property_id=current_property_id() AND plate=p_plate', 1),
    ('reserve_permit', 'p.plate=p_plate', 'p.property_id=current_property_id() AND p.plate=p_plate', 2),
    ('reserve_permit', 'UPDATE permits SET status=''void'' WHERE plate=p_plate', 'UPDATE permits SET status=''void'' WHERE property_id=current_property_id() AND plate=p_plate', 1),
    ('settle_order', 'WHERE other.id<>p.id AND', 'WHERE other.id<>p.id AND other.property_id=p.property_id AND', 1)
  ) AS c(name, old_text, new_text, expected)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname = change.name;
    found := (length(definition) - length(replace(definition, change.old_text, ''))) / length(change.old_text);
    IF found <> change.expected THEN
      RAISE EXCEPTION 'Expected % of "%" in %, found %', change.expected, change.old_text, change.name, found;
    END IF;
    EXECUTE replace(definition, change.old_text, change.new_text);
  END LOOP;
END
$migration$;

COMMIT;
