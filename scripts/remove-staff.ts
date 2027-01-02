import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client, type ClientBase } from "pg";
import { removeStaff } from "../lib/server/property-records";
import { closeDatabase, openDatabase, transactionAcrossProperties } from "../lib/sqlite";
import { connectionOptions } from "./setup-supabase";

/** Deletes a person's login and staff row. To come back they sign up again like anyone new. */
export async function removeStaffByEmail(client: ClientBase, email: string): Promise<{ propertyName: string | null }> {
  const normalized = email.trim().toLowerCase();
  if (!normalized.includes("@")) throw new Error("Enter a staff email address.");
  await client.query("BEGIN");
  try {
    const { rows: [login] } = await client.query<{ id: string }>(
      "SELECT id FROM auth.users WHERE lower(email)=$1 FOR UPDATE", [normalized]);
    if (!login) throw new Error("No login exists for that email.");
    await client.query("DELETE FROM auth.users WHERE id=$1", [login.id]);
    const properties = transactionAcrossProperties(tx => removeStaff(tx, normalized));
    await client.query("COMMIT");
    return { propertyName: properties.length ? properties.join(", ") : null };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main() {
  if (process.argv.length !== 3) throw new Error("Usage: npm run staff:remove -- <email>");
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const file = process.env.DATABASE_FILE;
  if (!file) throw new Error("DATABASE_FILE is required.");
  const client = new Client(connectionOptions(process.env));
  openDatabase(file);
  try {
    await client.connect();
    const email = process.argv[2].trim();
    const { propertyName } = await removeStaffByEmail(client, email);
    console.log(propertyName ? `Removed ${email} from ${propertyName} and deleted their login.` : `Deleted the login for ${email}. It had no property yet.`);
  } finally {
    closeDatabase();
    await client.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error && !("code" in error) ? error.message : "Could not remove staff. Check database access.");
    process.exitCode = 1;
  });
}
