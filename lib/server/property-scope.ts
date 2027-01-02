import "server-only";
import { withProperty } from "@/lib/db";
import { transaction, transactionAcrossProperties } from "@/lib/sqlite";
import { isPropertySlug } from "../property-slug";
import { AppError } from "./errors";
import { verifyPermitToken } from "../token";

// Each request finds its property from a record the server trusts, never from the browser.

/** Missing permits use an empty token so the caller's token check returns its normal not-found result. */
export async function withPermitToken<T>(token: string, fn: (token: string) => Promise<T>): Promise<T> {
  const permitId = verifyPermitToken(token);
  if (!permitId) return fn("");
  const [permit] = transactionAcrossProperties(tx =>
    tx.query<{ propertyId: number }>("SELECT property_id FROM main.permits WHERE id=$1", [permitId]));
  return permit ? withProperty(permit.propertyId, () => fn(token)) : fn("");
}

/** Every property's ID, for scheduled jobs that run each property under its own scope. */
export async function listPropertyIds(): Promise<number[]> {
  return transactionAcrossProperties(tx => tx.query<{ id: number }>("SELECT id FROM main.properties ORDER BY id")).map(p => p.id);
}

/** Resolve the public address before entering the property's scope. */
export async function withPropertySlug<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  if (!isPropertySlug(slug)) throw new AppError("property_not_found", "This parking property does not exist.");
  const [property] = transactionAcrossProperties(tx => tx.query<{ id: number }>("SELECT id FROM main.properties WHERE slug=$1", [slug]));
  if (!property) throw new AppError("property_not_found", "This parking property does not exist.");
  return withProperty(property.id, fn);
}

export async function propertyBrand(): Promise<{ slug: string; name: string; hasLogo: boolean }> {
  const [property] = transaction(tx => tx.query<{ slug: string; name: string; hasLogo: number }>(
    "SELECT slug, name, logo IS NOT NULL AS has_logo FROM properties",
  ));
  if (!property) throw new AppError("property_not_found", "This parking property does not exist.");
  return { ...property, hasLogo: Boolean(property.hasLogo) };
}

/** Properties guests can book: those with lot settings saved. Public names and logos only. */
export async function listLiveProperties(): Promise<{ slug: string; name: string; hasLogo: boolean }[]> {
  return transactionAcrossProperties(tx => tx.query<{ slug: string; name: string; hasLogo: number }>(
    "SELECT p.slug, p.name, p.logo IS NOT NULL AS has_logo FROM main.properties p WHERE EXISTS (SELECT 1 FROM main.settings s WHERE s.property_id = p.id) ORDER BY p.name COLLATE NOCASE, p.id",
  )).map(property => ({ ...property, hasLogo: Boolean(property.hasLogo) }));
}

export async function propertyLogo(slug: string): Promise<{ bytes: Buffer; type: string } | undefined> {
  if (!isPropertySlug(slug)) return undefined;
  const [logo] = transactionAcrossProperties(tx => tx.query<{ bytes: Buffer; type: string }>(
    "SELECT logo AS bytes, logo_type AS type FROM main.properties WHERE slug=$1 AND logo IS NOT NULL", [slug],
  ));
  return logo;
}

export async function stripeAccountPropertyName(accountId: string): Promise<string | undefined> {
  return transactionAcrossProperties(tx => tx.query<{ name: string }>(
    "SELECT p.name FROM main.properties p JOIN main.stripe_accounts a ON a.property_id=p.id WHERE a.stripe_account_id=$1", [accountId],
  ))[0]?.name;
}
