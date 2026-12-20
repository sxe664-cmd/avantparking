import "server-only";
import { reportIncident } from "@/lib/server/incidents";
import { Pool, types } from "pg";
import { databaseConnectionOptions } from "./database-tls";
import { AppError } from "./server/errors";

const connectionTimeoutMillis = 2_000;
const queryTimeoutMillis = 4_000;
export const DB_QUERY_BUDGET_MS = connectionTimeoutMillis + queryTimeoutMillis;

let pool: Pool | undefined;

export async function query<T>(text: string, params?: unknown[]): Promise<T[]> {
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

  const { rows } = await pool.query<Record<string, unknown>>(text, params);
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        value instanceof Date ? value.toISOString() : value,
      ]),
    ) as T,
  );
}
