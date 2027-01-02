import { beforeAll, afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { startDatabase } from "../sqlite/harness";
import { openSql } from "../sqlite/sql";
import { flushIncidents } from "@/lib/server/incidents";
const mail = vi.hoisted(() => ({ send: vi.fn<(message: Record<string, unknown>) => Promise<{accepted:string[]}>>(async () => ({accepted:["guest@example.test"]})), transport: vi.fn(), property: 1 }));
vi.mock("nodemailer", () => ({ default: {createTransport: mail.transport} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ withStaff: async (fn: (staff: {userId:string}) => Promise<unknown>) => withProperty(mail.property, () => fn({userId: actor})) }));
import { withProperty } from "@/lib/db";
import { sendPayLink } from "@/app/staff/actions";
const actor="00000000-0000-4000-8000-000000000001";
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
beforeAll(() => {
 vi.stubEnv("NEXT_PUBLIC_SITE_URL","https://parking.example");
 vi.stubEnv("SMTP_LOGIN","shared-login");
 vi.stubEnv("SMTP_KEY","shared-key");
 vi.stubEnv("MAIL_FROM","parking@example.test");
});
afterAll(()=>vi.unstubAllEnvs());
beforeEach(()=>{
 db=startDatabase();
 sql=openSql(db.file);
 vi.stubEnv("SMTP_KEY","shared-key");
 mail.property=1;mail.send.mockClear();mail.transport.mockClear();mail.transport.mockReturnValue({sendMail:mail.send});
 sql.query("INSERT INTO main.stripe_accounts(property_id,secret_key_ciphertext,livemode,charges_enabled,updated_at) VALUES(1,'test-ciphertext',0,1,at(0))");
 sql.query("UPDATE main.properties SET name='Hotel One',slug='hotel-one' WHERE id=1");
});
afterEach(async()=>{
 await flushIncidents();
 sql.close();
 db.stop();
});
test("action sends one email through the shared account and records one audit without a permit",async()=>{
 sql.query("DELETE FROM main.audit_events WHERE property_id=1");
 const before=sql.query("SELECT count(*) FROM main.permits");
 expect(await sendPayLink({plate:"ab-123",email:"guest+parking@example.test",propertyId:101})).toEqual({ok:true,data:undefined});
 expect(mail.transport).toHaveBeenCalledTimes(1);
 expect(mail.transport.mock.calls[0][0]).toMatchObject({auth:{user:"shared-login",pass:"shared-key"}});
 expect(mail.send).toHaveBeenCalledTimes(1);
 expect(mail.send.mock.calls[0][0]).toMatchObject({to:{address:"guest+parking@example.test",name:""},from:{address:"parking@example.test",name:"Hotel One Parking"},subject:"Pay for parking at Hotel One",text:expect.stringContaining("https://parking.example/hotel-one?plate=AB123&email=guest%2Bparking%40example.test"),html:expect.stringContaining("Pay for parking</a>")});
 expect(sql.query("SELECT property_id,permit_id,actor,action FROM main.audit_events").rows).toEqual([{property_id:1,permit_id:null,actor,action:"pay_link_sent"}]);
 expect(sql.query("SELECT count(*) FROM main.permits").rows).toEqual(before.rows);
});
test("refuses without shared mail configuration and writes no audit",async()=>{
 vi.stubEnv("SMTP_KEY",undefined);
 expect(await sendPayLink({plate:"AB123",email:"guest@example.test"})).toEqual({ok:false,error:"Guest emails are unavailable. Contact your administrator."});
 expect(mail.send).not.toHaveBeenCalled();
 expect(sql.query("SELECT * FROM main.audit_events").rows).toEqual([]);
});
test("another property's staff cannot select this property's booking page",async()=>{
 mail.property=101;
 expect(await sendPayLink({plate:"AB123",email:"guest@example.test",propertyId:1,property:"hotel-one"})).toMatchObject({ok:false});
 expect(mail.send).not.toHaveBeenCalled();
});

const guest = {plate:"AB123",email:"guest@example.test"};
test.each(["missing", "paused"])("refuses a pay link when payments are %s", async state => {
 mail.send.mockClear();
 if(state === "missing") sql.query("DELETE FROM main.stripe_accounts WHERE property_id=1");
 else sql.query("UPDATE main.stripe_accounts SET charges_enabled=0 WHERE property_id=1");
 sql.query("DELETE FROM main.audit_events WHERE property_id=1");
 expect(await sendPayLink(guest)).toEqual({ok:false,error:"This lot is not taking payments yet. Finish Stripe setup in Settings first."});
 expect(mail.send).not.toHaveBeenCalled();
 expect(sql.query("SELECT * FROM main.audit_events").rows).toEqual([]);
});
function seedLinks(count:number, age=0, property=1) {
 for (let i=0; i<count; i++) sql.query("INSERT INTO main.audit_events(id,property_id,actor,action,created_at) VALUES(uuid(),$1,$2,'pay_link_sent',at($3))",[property,actor,-age]);
}
test("limits each property to 30 pay links in a rolling hour",async()=>{
 mail.send.mockClear();sql.query("DELETE FROM main.audit_events WHERE property_id=1");
 seedLinks(30,61*60);seedLinks(30,0,101);seedLinks(29);
 expect(await sendPayLink(guest)).toEqual({ok:true,data:undefined});
 expect(await sendPayLink(guest)).toEqual({ok:false,error:"This property sent 30 pay links in the last hour. Try again later."});
 expect(mail.send).toHaveBeenCalledTimes(1);
});
test("two concurrent sends cannot both take the 30th allowance",async()=>{
 mail.send.mockClear();sql.query("DELETE FROM main.audit_events WHERE property_id=1");seedLinks(29);
 const results=await Promise.all([sendPayLink(guest),sendPayLink(guest)]);
 expect(results.filter(result=>result.ok)).toHaveLength(1);
 expect(results.filter(result=>!result.ok)).toEqual([{ok:false,error:"This property sent 30 pay links in the last hour. Try again later."}]);
 expect(mail.send).toHaveBeenCalledTimes(1);
 expect(sql.query("SELECT count(*) AS count FROM main.audit_events WHERE property_id=1 AND action='pay_link_sent'").rows).toEqual([{count:30}]);
});
