import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client, type ClientBase } from "pg";
import { connectionOptions } from "./setup-supabase";

/** Deletes a person's login and staff row. To come back they sign up again like anyone new. */
export async function removeStaffByEmail(client: ClientBase, email: string): Promise<{ propertyName: string | null }> {
  const normalized = email.trim().toLowerCase();
  if (!normalized.includes("@")) throw new Error("Enter a staff email address.");
  await client.query("BEGIN");
  try {
    const { rows: [login] } = await client.query<{ id: string; property_id: number | null; name: string | null }>(
      `SELECT u.id, s.property_id, p.name FROM auth.users u
       LEFT JOIN public.staff s ON s.user_id=u.id LEFT JOIN public.properties p ON p.id=s.property_id
       WHERE lower(u.email)=$1 FOR UPDATE OF u`, [normalized]);
    if (!login) throw new Error("No login exists for that email.");
    if (login.property_id !== null) {
      await client.query("DELETE FROM public.staff WHERE user_id=$1", [login.id]);
      await client.query(`INSERT INTO public.audit_events(property_id,permit_id,actor,action,details)
        VALUES($1,NULL,'owner','staff_removed',jsonb_build_object('userId',$2::text,'email',$3::text))`,
        [login.property_id, login.id, normalized]);
    }
    await client.query("DELETE FROM auth.users WHERE id=$1", [login.id]);
    await client.query("COMMIT");
    return { propertyName: login.name };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main() {
  if (process.argv.length !== 3) throw new Error("Usage: npm run staff:remove -- <email>");
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const client = new Client(connectionOptions(process.env));
  try {
    await client.connect();
    const email = process.argv[2].trim();
    const { propertyName } = await removeStaffByEmail(client, email);
    console.log(propertyName ? `Removed ${email} from ${propertyName} and deleted their login.` : `Deleted the login for ${email}. It had no property yet.`);
  } finally { await client.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error && !("code" in error) ? error.message : "Could not remove staff. Check database access.");
    process.exitCode = 1;
  });
}
