import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { startDatabase } from '../db/harness';
let database: Awaited<ReturnType<typeof startDatabase>>;
let server: Server;
let failure = false;
const sends = new Map<string, unknown>();
vi.mock('../../lib/db', () => ({ query: async (text: string, params: unknown[]) => {
  const { rows } = await database.pool.query(text, params);
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_,c: string)=>c.toUpperCase()), value instanceof Date ? value.toISOString() : value])));
} }));
import { runNotificationJob } from '../../lib/server/notifications';
import { POST } from '../../app/api/cron/route';
beforeAll(async () => {
  database = await startDatabase();
  server = createServer(async (request,response) => {
    let body=''; for await (const chunk of request) body += chunk;
    response.setHeader('content-type','application/json');
    if (failure) { response.writeHead(503); response.end(JSON.stringify({name:'application_error',message:'Try later'})); return; }
    const key = String(request.headers['idempotency-key']);
    sends.set(key,JSON.parse(body));
    response.end(JSON.stringify({id:'email_'+key}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address(); if (!address || typeof address==='string') throw new Error('No port');
  process.env.RESEND_BASE_URL=`http://127.0.0.1:${address.port}`;
  process.env.RESEND_API_KEY='re_test'; process.env.EMAIL_FROM='parking@example.com';
  process.env.NEXT_PUBLIC_SITE_URL='http://localhost:3000'; process.env.PERMIT_LINK_SECRET='test-secret-not-production';
},120000);
afterAll(async () => { if (server) await new Promise<void>(resolve=>server.close(()=>resolve())); if(database) await database.stop(); vi.unstubAllEnvs(); },30000);
beforeEach(async () => {
  failure=false; sends.clear(); process.env.RESEND_API_KEY='re_test';
  await database.pool.query('TRUNCATE notifications,audit_events,refunds,orders,permits,staff CASCADE');
  await database.pool.query('UPDATE settings SET notify_expiring=false,notify_expired=false');
});
async function notification(kind='confirmation') {
  const {rows:[p]} = await database.pool.query("INSERT INTO permits(room,plate,make,color,email,mode,status,source,starts_at,ends_at) VALUES('<b>101</b>','ABC123','','','guest@example.com','hourly','active','online',now(),now()+interval '1 hour') RETURNING id");
  const key = `${kind}:${p.id}:old`;
  await database.pool.query('INSERT INTO notifications(permit_id,kind,dedupe_key) VALUES($1,$2,$3)',[p.id,kind,key]);
  return {id:p.id,key};
}
test('retries are bounded at five and missing configuration never marks sent',async()=>{
  await notification(); delete process.env.RESEND_API_KEY;
  for(let i=0;i<7;i++) {
    await runNotificationJob();
    await database.pool.query("UPDATE notifications SET next_attempt_at=now()-interval '1 minute'");
  }
  const {rows:[n]}=await database.pool.query('SELECT * FROM notifications');
  expect(n.status).toBe('failed'); expect(n.attempts).toBe(5); expect(n.last_error).toContain('RESEND_API_KEY'); expect(sends.size).toBe(0);
});
test('provider failures retry, stale claims reuse provider key, and HTML escapes guest values',async()=>{
  const {key}=await notification(); failure=true;
  await runNotificationJob(); expect(sends.size).toBe(0);
  failure=false; await database.pool.query('UPDATE notifications SET next_attempt_at=now()');
  await runNotificationJob(); await runNotificationJob();
  expect(sends.size).toBe(1);
  const email=sends.get(key) as {html:string;text:string};
  expect(email.html).toContain('&lt;b&gt;101&lt;/b&gt;'); expect(email.html).not.toContain('<b>101</b>'); expect(email.text).toContain('/p/');
  await database.pool.query("UPDATE notifications SET status='sending',locked_at=now()-interval '11 minutes'");
  await runNotificationJob(); expect(sends.size).toBe(1);
  expect((await database.pool.query('SELECT status FROM notifications')).rows[0].status).toBe('sent');
});
test('both stale reminder types are marked skipped without sending',async()=>{
  await notification('expiring'); await notification('expired');
  await runNotificationJob();
  expect(sends.size).toBe(0);
  expect((await database.pool.query("SELECT count(*)::int n FROM notifications WHERE status='sent' AND last_error='skipped: stale'")).rows[0].n).toBe(2);
});
test('cron rejects absent secret, missing bearer, and wrong bearer',async()=>{
  delete process.env.CRON_SECRET;
  expect((await POST(new Request('http://local/api/cron',{method:'POST'}))).status).toBe(401);
  process.env.CRON_SECRET='secret';
  expect((await POST(new Request('http://local/api/cron',{method:'POST',headers:{authorization:'Bearer wrong'}}))).status).toBe(401);
  expect((await POST(new Request('http://local/api/cron',{method:'POST',headers:{authorization:'Bearer secret'}}))).status).toBe(200);
});

