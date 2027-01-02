import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { reportIncident } from "@/lib/server/incidents";
import { Pool, types } from "pg";
import { databaseConnectionOptions } from "./database-tls";
import { AppError } from "./server/errors";

const connectionTimeoutMillis = 2_000;
const queryTimeoutMillis = 4_000;
export const DB_QUERY_BUDGET_MS = connectionTimeoutMillis + queryTimeoutMillis;

let pool: Pool | undefined;
const propertyScope = new AsyncLocalStorage<number>();

/** Runs fn with every query() inside it limited to one property's rows. */
export async function withProperty<T>(propertyId: number, fn: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(propertyId) || propertyId < 1) {
    throw new AppError("configuration_error", "A property ID must be a positive integer.");
  }
  try {
    return await propertyScope.run(propertyId, fn);
  } catch (error) {
    // Callers often report a failure after its scope has ended; remember where it happened.
    // The innermost scope records first. Errors are created per throw here, so none is reused across properties.
    if (typeof error === "object" && error !== null && !errorProperties.has(error)) errorProperties.set(error, propertyId);
    throw error;
  }
}

const errorProperties = new WeakMap<object, number>();

/** The property of the current request, or of the scope an error was thrown in. */
export function currentPropertyId(error?: unknown): number | undefined {
  return propertyScope.getStore()
    ?? (typeof error === "object" && error !== null ? errorProperties.get(error) : undefined)
    ?? testProperty;
}

let testProperty: number | undefined;
/** Tests that call services directly, outside a request, opt in to one property here. Never called by the app. */
export function useTestProperty(propertyId: number | undefined): void {
  testProperty = propertyId;
}

/** Runs as parking_app with the request's property, so row level security filters every statement. */
export async function query<T>(text: string, params?: unknown[]): Promise<T[]> {
  const propertyId = currentPropertyId();
  if (propertyId === undefined) throw new AppError("configuration_error", "No property is set for this request.");
  const client = await getPool().then(p => p.connect());
  let broken = false;
  try {
    // propertyId was checked to be a positive integer in withProperty, so it is safe to inline.
    await client.query(`BEGIN; SET LOCAL ROLE parking_app; SELECT set_config('app.property_id', '${propertyId}', true)`);
    const { rows } = await client.query<Record<string, unknown>>(text, params);
    await client.query("COMMIT");
    return camelRows<T>(rows);
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { broken = true; }
    throw error;
  } finally {
    // A connection that could not roll back may still hold the role and property; destroy it.
    client.release(broken);
  }
}

/**
 * Runs as the connecting owner, across all properties. Only for finding which property a trusted
 * record belongs to, listing properties, and the alert repeat limits. Lint limits who may import it.
 */
export async function unscopedQuery<T>(text: string, params?: unknown[]): Promise<T[]> {
  const { rows } = await (await getPool()).query<Record<string, unknown>>(text, params);
  return camelRows<T>(rows);
}

async function getPool(): Promise<Pool> {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new AppError("configuration_error", "DATABASE_URL is required.");
    if (!URL.canParse(connectionString)) {
      throw new AppError("configuration_error", "DATABASE_URL must be a PostgreSQL connection URL.");
    }

    const endpoint = new URL(connectionString);
    if (endpoint.protocol !== "postgres:" && endpoint.protocol !== "postgresql:") {
      throw new AppError("configuration_error", "DATABASE_URL must be a PostgreSQL connection URL.");
    }
    // Keep the configured query budget independent of connection-string overrides.
    endpoint.searchParams.delete("connectionTimeoutMillis");
    endpoint.searchParams.delete("query_timeout");
    pool = new Pool({
      ...databaseConnectionOptions(endpoint),
      max: 3,
      connectionTimeoutMillis,
      query_timeout: queryTimeoutMillis,
      idleTimeoutMillis: 5_000,
      allowExitOnIdle: true,
      types: {
        getTypeParser(oid, format) {
          if (oid === types.builtins.TIME && format !== "binary") {
            return (value: string) => value.slice(0, 5);
          }
          return types.getTypeParser(oid, format);
        },
      },
    });
    pool.on("error", (error) => void reportIncident({ kind: "database_connection_failed", error }));
  }
  return pool;
}

export function camelRows<T>(rows: Record<string, unknown>[]): T[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        value instanceof Date ? value.toISOString() : value,
      ]),
    ) as T,
  );
}
