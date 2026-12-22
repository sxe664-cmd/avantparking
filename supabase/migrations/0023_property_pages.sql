-- Column changes retain the existing property_scope policy and table/column grants.
ALTER TABLE public.properties
  DROP COLUMN logo_path,
  ADD COLUMN logo bytea,
  ADD COLUMN logo_type text,
  ADD CONSTRAINT properties_logo_check CHECK (
    (logo IS NULL AND logo_type IS NULL) OR
    (logo IS NOT NULL AND logo_type IS NOT NULL
      AND logo_type IN ('image/png', 'image/jpeg', 'image/webp')
      AND octet_length(logo) <= 262144)
  ),
  ADD CONSTRAINT properties_slug_length_check CHECK (length(slug) BETWEEN 1 AND 63),
  ADD CONSTRAINT properties_slug_reserved_check CHECK (slug NOT IN (
    'staff', 'api', 'p', 'privacy', 'terms', 'refunds', '_next',
    'favicon.ico', 'robots.txt', 'sitemap.xml', 'icon', 'apple-icon', 'manifest',
    'health', 'healthz', 'ready', 'readyz', 'livez', 'status'
  ));
