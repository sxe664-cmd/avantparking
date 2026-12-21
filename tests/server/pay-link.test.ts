import { beforeAll, afterAll, beforeEach, expect, test, vi } from "vitest";
import { startDatabase } from "../db/harness";
const mail = vi.hoisted(() => ({ send: vi.fn<(message: Record<string, unknown>) => Promise<{accepted:string[]}>>(async () => ({accepted:["guest@example.test"]})), transport: vi.fn(), property: 1 }));
vi.mock("nodemailer", () => ({ default: {createTransport: mail.transport} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ withStaff: async (fn: (staff: {userId:string}) => Promise<unknown>) => withProperty(mail.property, () => fn({userId: actor})) }));
vi.mock("@/lib/db", async original => ({ ...await original<typeof import("@/lib/db")>(), query: async (sql:string, args?:unknown[]) => {
 const client=await database.pool.connect();
 try {
 await client.query("BEGIN");
 await client.query("SET LOCAL ROLE parking_app");
 await client.query("SELECT set_config('app.property_id',$1,true)",[String(currentPropertyId())]);
 const {rows}=await client.query(sql,args);
 await client.query("COMMIT");
 return rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k.replace(/_([a-z])/g,(_,c:string)=>c.toUpperCase()),v])));
 } catch(error) {await client.query("ROLLBACK");throw error;} finally {client.release();}
} }));
import { withProperty, currentPropertyId } from "@/lib/db";
import { saveMailAccount } from "@/lib/server/mail-account";
import { sendPayLink } from "@/app/staff/actions";
const actor="00000000-0000-4000-8000-000000000001";
let database: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async()=>{database=await startDatabase();});
afterAll(async()=>{if(database) await database.stop();vi.unstubAllEnvs();});
beforeEach(async()=>{
 vi.stubEnv("NEXT_PUBLIC_SITE_URL","https://parking.example");
 vi.stubEnv("MAIL_SECRET_KEY","pay-link-test-secret-with-at-least-32-characters");
 mail.property=1;mail.send.mockClear();mail.transport.mockClear();mail.transport.mockReturnValue({sendMail:mail.send});
 await database.ownerPool.query("DELETE FROM mail_account; DELETE FROM audit_events; UPDATE properties SET name='Hotel One',slug='hotel-one' WHERE id=1");
});
async function connect(id:number){await withProperty(id,()=>saveMailAccount({login:`account-${id}`,address:`desk${id}@example.test`,senderName:`Hotel ${id}`,smtpKey:`smtp-key-${id}`},actor));}
test("action sends one email through its property's account and records one audit without a permit",async()=>{
 await connect(1);await connect(101);
 await database.ownerPool.query("DELETE FROM audit_events");
 const before=await database.ownerPool.query("SELECT count(*) FROM permits");
 expect(await sendPayLink({plate:"ab-123",email:"guest+parking@example.test",propertyId:101})).toEqual({ok:true,data:undefined});
 expect(mail.transport).toHaveBeenCalledTimes(1);
 expect(mail.transport.mock.calls[0][0]).toMatchObject({auth:{user:"account-1",pass:"smtp-key-1"}});
 expect(mail.send).toHaveBeenCalledTimes(1);
 expect(mail.send.mock.calls[0][0]).toMatchObject({to:{address:"guest+parking@example.test",name:""},subject:"Pay for parking at Hotel One",text:expect.stringContaining("https://parking.example/hotel-one?plate=AB123&email=guest%2Bparking%40example.test"),html:expect.stringContaining("Pay for parking</a>")});
 expect((await database.ownerPool.query("SELECT property_id,permit_id,actor,action FROM audit_events")).rows).toEqual([{property_id:1,permit_id:null,actor,action:"pay_link_sent"}]);
 expect((await database.ownerPool.query("SELECT count(*) FROM permits")).rows).toEqual(before.rows);
});
test("refuses without Brevo and writes no audit",async()=>{
 expect(await sendPayLink({plate:"AB123",email:"guest@example.test"})).toEqual({ok:false,error:"Guest emails are off. Connect Brevo in Settings first."});
 expect(mail.send).not.toHaveBeenCalled();
 expect((await database.ownerPool.query("SELECT * FROM audit_events")).rows).toEqual([]);
});
test("another property's staff cannot select this property's account or booking page",async()=>{
 await connect(1);mail.property=101;
 expect(await sendPayLink({plate:"AB123",email:"guest@example.test",propertyId:1,property:"hotel-one"})).toMatchObject({ok:false});
 expect(mail.send).not.toHaveBeenCalled();
});
