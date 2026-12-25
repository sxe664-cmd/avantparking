import { expect, test } from "vitest";
import { startDatabase } from "./harness";
import { removeStaffByEmail } from "../../scripts/remove-staff";

test("owner removal is case insensitive, scoped, audited, repeatable and refuses unknown email", async () => {
  const db = await startDatabase();
  const client = await db.ownerPool.connect();
  try {
    await client.query("INSERT INTO staff(user_id,email) VALUES('aaaaaaaa-0000-4000-8000-000000000001','Desk@example.test')");
    await expect(removeStaffByEmail(client, "desk@example")).rejects.toThrow("No staff row");
    expect(await removeStaffByEmail(client," DESK@example.test ")).toEqual({propertyName:"Sense28",alreadyRemoved:false});
    expect(await removeStaffByEmail(client,"desk@example.test")).toEqual({propertyName:"Sense28",alreadyRemoved:true});
    expect((await client.query("SELECT removed_at FROM staff WHERE lower(email)='desk@example.test'")).rows[0].removed_at).not.toBeNull();
    expect((await client.query("SELECT * FROM audit_events WHERE action='staff_removed'")).rows).toHaveLength(1);
    await expect(removeStaffByEmail(client,"missing@example.test")).rejects.toThrow("No staff row");
  } finally { client.release(); await db.stop(); }
});
