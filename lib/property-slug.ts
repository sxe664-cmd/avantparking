// App routes and Next metadata/assets must never be captured by a property address.
export const RESERVED_SLUGS = [
  "staff", "api", "p", "privacy", "terms", "refunds", // Existing application routes.
  "_next", // Next's runtime assets.
  "favicon.ico", "robots.txt", "sitemap.xml", // Next's public metadata files.
  "icon", "apple-icon", "manifest", // Next's metadata endpoints.
  "health", "healthz", "ready", "readyz", "livez", "status", // Infrastructure health, readiness and liveness probes.
] as const;

export function isPropertySlug(value: string): boolean {
  return value.length >= 1 && value.length <= 63
    && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)
    && !RESERVED_SLUGS.some(slug => slug === value);
}
