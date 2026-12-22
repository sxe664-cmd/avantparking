import "server-only";
import { query, unscopedQuery, withProperty } from "@/lib/db";
import { isPropertySlug } from "../property-slug";
import { AppError } from "./errors";
import { verifyPermitToken } from "../token";

// Each request finds its property from a record the server trusts, never from the browser.

/** Missing permits use an empty token so the caller's token check returns its normal not-found result. */
export async function withPermitToken<T>(token: string, fn: (token: string) => Promise<T>): Promise<T> {
  const permitId = verifyPermitToken(token);
  if (!permitId) return fn("");
  const [permit] = await unscopedQuery<{ propertyId: number }>("SELECT property_id FROM permits WHERE id=$1", [permitId]);
  return permit ? withProperty(permit.propertyId, () => fn(token)) : fn("");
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

/** Properties guests can book: those with lot settings saved. Public names and logos only. */
export async function listLiveProperties(): Promise<{ slug: string; name: string; hasLogo: boolean }[]> {
  return unscopedQuery<{ slug: string; name: string; hasLogo: boolean }>(
    "SELECT p.slug, p.name, p.logo IS NOT NULL AS has_logo FROM properties p WHERE EXISTS (SELECT 1 FROM settings s WHERE s.property_id = p.id) ORDER BY p.name, p.id",
  );
}

export async function propertyLogo(slug: string): Promise<{ bytes: Buffer; type: string } | undefined> {
  if (!isPropertySlug(slug)) return undefined;
  const [logo] = await unscopedQuery<{ bytes: Buffer; type: string }>(
    "SELECT logo AS bytes, logo_type AS type FROM properties WHERE slug=$1 AND logo IS NOT NULL", [slug],
  );
  return logo;
}
