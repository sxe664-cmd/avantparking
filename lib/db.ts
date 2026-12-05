import "server-only";
import { Pool, types } from "pg";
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
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    const ca = process.env.DATABASE_CA_CERT?.replaceAll("\\n", "\n").trim() || undefined;
    // Keep the configured query budget independent of connection-string overrides.
    endpoint.searchParams.delete("connectionTimeoutMillis");
    endpoint.searchParams.delete("query_timeout");
    // Connection-string SSL options otherwise override the pool's SSL configuration.
    endpoint.searchParams.delete("sslmode");
    endpoint.searchParams.delete("ssl");
    if (local || ca) {
      for (const name of ["sslcert", "sslkey", "sslrootcert", "sslnegotiation"]) {
        endpoint.searchParams.delete(name);
      }
    }
    pool = new Pool({
      connectionString: endpoint.toString(),
      ssl: local ? false : { rejectUnauthorized: true, ca },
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
    pool.on("error", (error) => console.error("Idle database connection failed", error.message));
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
