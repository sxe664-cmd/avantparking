import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Client, type ClientBase } from "pg";
import { connectionOptions } from "./setup-supabase";

export async function removeStaffByEmail(client: ClientBase, email: string) {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) throw new Error("Enter a staff email address.");
  await client.query("BEGIN");
  try {
    const { rows: [member] } = await client.query<{ user_id: string; property_id: number; name: string; removed_at: Date | null }>(
      `SELECT s.user_id,s.property_id,p.name,s.removed_at FROM public.staff s
       JOIN public.properties p ON p.id=s.property_id WHERE lower(s.email)=$1 FOR UPDATE OF p,s`, [normalized]);
    if (!member) throw new Error("No staff row exists for that email.");
    if (!member.removed_at) {
      await client.query("UPDATE public.staff SET removed_at=now() WHERE user_id=$1", [member.user_id]);
      await client.query(`INSERT INTO public.audit_events(property_id,permit_id,actor,action,details)
        VALUES($1,NULL,'owner','staff_removed',jsonb_build_object('userId',$2::text,'email',$3::text))`,
        [member.property_id,member.user_id,normalized]);
    }
    await client.query("COMMIT");
    return { propertyName: member.name, alreadyRemoved: member.removed_at !== null };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main() {
  if (process.argv.length !== 3) throw new Error("Usage: npm run staff:remove -- <email>");
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const client = new Client(connectionOptions(process.env));
  try {
    await client.connect();
    const result = await removeStaffByEmail(client, process.argv[2]);
    console.log(`${result.alreadyRemoved ? "Already removed from" : "Removed from"} ${result.propertyName}.`);
  } finally { await client.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error && !("code" in error) ? error.message : "Could not remove staff. Check database access.");
    process.exitCode = 1;
  });
}
