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
 await database.ownerPool.query("DELETE FROM stripe_accounts; INSERT INTO stripe_accounts(property_id,secret_key_ciphertext,livemode,charges_enabled) VALUES(1,'test-ciphertext',false,true); DELETE FROM mail_account; DELETE FROM audit_events; UPDATE properties SET name='Hotel One',slug='hotel-one' WHERE id=1");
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

const guest = {plate:"AB123",email:"guest@example.test"};
test.each(["missing", "paused"])("refuses a pay link when payments are %s", async state => {
 await connect(1);mail.send.mockClear();
 if(state === "missing") await database.ownerPool.query("DELETE FROM stripe_accounts");
 else await database.ownerPool.query("UPDATE stripe_accounts SET charges_enabled=false");
 await database.ownerPool.query("DELETE FROM audit_events");
 expect(await sendPayLink(guest)).toEqual({ok:false,error:"This lot is not taking payments yet. Finish Stripe setup in Settings first."});
 expect(mail.send).not.toHaveBeenCalled();
 expect((await database.ownerPool.query("SELECT * FROM audit_events")).rows).toEqual([]);
});
async function seedLinks(count:number, age="0 minutes", property=1) {
 await database.ownerPool.query("INSERT INTO audit_events(property_id,actor,action,created_at) SELECT $1,$2,'pay_link_sent',clock_timestamp()-$3::interval FROM generate_series(1,$4::int)",[property,actor,age,count]);
}
test("limits each property to 30 pay links in a rolling hour",async()=>{
 await connect(1);mail.send.mockClear();await database.ownerPool.query("DELETE FROM audit_events");
 await seedLinks(30,"61 minutes");await seedLinks(30,"0 minutes",101);await seedLinks(29);
 expect(await sendPayLink(guest)).toEqual({ok:true,data:undefined});
 expect(await sendPayLink(guest)).toEqual({ok:false,error:"This property sent 30 pay links in the last hour. Try again later."});
 expect(mail.send).toHaveBeenCalledTimes(1);
});
test("two concurrent sends cannot both take the 30th allowance",async()=>{
 await connect(1);mail.send.mockClear();await database.ownerPool.query("DELETE FROM audit_events");await seedLinks(29);
 await database.ownerPool.query(`CREATE OR REPLACE FUNCTION slow_pay_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.2); RETURN NEW; END $$;
 CREATE TRIGGER slow_pay_link BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION slow_pay_link()`);
 try {
 const results=await Promise.all([sendPayLink(guest),sendPayLink(guest)]);
 expect(results.filter(result=>result.ok)).toHaveLength(1);
 expect(results.filter(result=>!result.ok)).toEqual([{ok:false,error:"This property sent 30 pay links in the last hour. Try again later."}]);
 expect(mail.send).toHaveBeenCalledTimes(1);
 expect((await database.ownerPool.query("SELECT count(*)::int AS count FROM audit_events WHERE property_id=1 AND action='pay_link_sent'")).rows).toEqual([{count:30}]);
 } finally { await database.ownerPool.query("DROP TRIGGER slow_pay_link ON audit_events; DROP FUNCTION slow_pay_link()"); }
});
