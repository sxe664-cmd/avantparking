import "server-only";
import { query, unscopedQuery, withProperty } from "@/lib/db";
import { isPropertySlug } from "../property-slug";
import { AppError } from "./errors";
import { verifyPermitToken } from "../token";

// Each request finds its property from a record the server trusts, never from the browser.

// shortcut: guest pages have no property address yet, so the booking page serves this property;
// the property-pages branch replaces it with the /[slug] in the address.
const GUEST_PROPERTY_SLUG = "sense28";

async function propertyBySlug(slug: string): Promise<number> {
  const [property] = await unscopedQuery<{ id: number }>("SELECT id FROM properties WHERE slug=$1", [slug]);
  if (!property) throw new AppError("configuration_error", "The parking property for this page does not exist.");
  return property.id;
}

/** The booking page, before a guest has a permit. */
export async function withGuestProperty<T>(fn: () => Promise<T>): Promise<T> {
  return withProperty(await propertyBySlug(GUEST_PROPERTY_SLUG), fn);
}

/**
 * A guest holding a permit link. A forged token never reaches the database: fn runs unscoped and
 * its own token check finds nothing. A valid token for a missing permit runs under the booking
 * page's property, where the lookup finds nothing, so the caller shows its usual not-found result.
 */
export async function withPermitToken<T>(token: string, fn: () => Promise<T>): Promise<T> {
  const permitId = verifyPermitToken(token);
  if (!permitId) return fn();
  const [permit] = await unscopedQuery<{ propertyId: number }>("SELECT property_id FROM permits WHERE id=$1", [permitId]);
  return permit ? withProperty(permit.propertyId, fn) : withGuestProperty(fn);
}

/**
 * A Stripe event about a checkout, payment or refund this app created, found by any ID Stripe sends
 * back, including the order ID in checkout metadata when the session ID was never saved.
 * Returns undefined when no property recognizes the event.
 */
export async function withStripePayment<T>(
  ids: { orderId?: string; sessionId?: string; paymentIntentId?: string; refundId?: string; localRefundId?: string },
  fn: () => Promise<T>,
): Promise<T | undefined> {
  const [match] = await unscopedQuery<{ propertyId: number }>(`
    SELECT property_id FROM orders WHERE id::text=$5 OR stripe_session_id=$1 OR stripe_payment_intent_id=$2
    UNION ALL SELECT property_id FROM refunds WHERE stripe_refund_id=$3 OR id::text=$4
    LIMIT 1`, [ids.sessionId ?? null, ids.paymentIntentId ?? null, ids.refundId ?? null, ids.localRefundId ?? null,
    ids.orderId ?? null]);
  return match ? withProperty(match.propertyId, fn) : undefined;
}

/** Every property's ID, for scheduled jobs that run each property under its own scope. */
export async function listPropertyIds(): Promise<number[]> {
  return (await unscopedQuery<{ id: number }>("SELECT id FROM properties ORDER BY id")).map(p => p.id);
}

/** Resolve the public address before entering the property's RLS scope. */
export async function withPropertySlug<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  if (!isPropertySlug(slug)) throw new AppError("property_not_found", "This parking property does not exist.");
  const [property] = await unscopedQuery<{ id: number }>("SELECT id FROM properties WHERE slug=$1", [slug]);
  if (!property) throw new AppError("property_not_found", "This parking property does not exist.");
  return withProperty(property.id, fn);
}

export async function propertyBrand(): Promise<{ slug: string; name: string; hasLogo: boolean }> {
  const [property] = await query<{ slug: string; name: string; hasLogo: boolean }>(
    "SELECT slug, name, logo IS NOT NULL AS has_logo FROM properties",
  );
  if (!property) throw new AppError("property_not_found", "This parking property does not exist.");
  return property;
}

export async function propertyLogo(slug: string): Promise<{ bytes: Buffer; type: string } | undefined> {
  if (!isPropertySlug(slug)) return undefined;
  const [logo] = await unscopedQuery<{ bytes: Buffer; type: string }>(
    "SELECT logo AS bytes, logo_type AS type FROM properties WHERE slug=$1 AND logo IS NOT NULL", [slug],
  );
  return logo;
}
