import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { sendPermitEmail } from '../../lib/server/email';
import type { Permit, Settings } from '../../lib/types';
let server: Server;
let received: {key: string; body: {html: string; text: string; subject: string}};
const permit = { id:'00000000-0000-4000-8000-000000000001',plate:'ABC123',room:'<script>alert(1)</script>',email:'guest@example.com',endsAt:'2026-12-04T18:00:00Z' } as Permit;
const settings = {propertyName:'Hotel & Spa',timezone:'America/New_York'} as Settings;
beforeAll(async()=>{
  server=createServer(async(req,res)=>{
    let data=''; for await(const chunk of req) data+=chunk;
    received={key:String(req.headers['idempotency-key']),body:JSON.parse(data)};
    res.setHeader('content-type','application/json');res.end(JSON.stringify({id:'email_test'}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('No port');
  vi.stubEnv('RESEND_BASE_URL',`http://127.0.0.1:${address.port}`);
  vi.stubEnv('RESEND_API_KEY','re_test');vi.stubEnv('EMAIL_FROM','parking@example.com');
  vi.stubEnv('NEXT_PUBLIC_SITE_URL','https://parking.example');vi.stubEnv('PERMIT_LINK_SECRET','test-only');
});
afterAll(async()=>{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));vi.unstubAllEnvs();});
test('all four email kinds reach the fake provider with escaped HTML, local time, amount and secure link',async()=>{
  for(const kind of ['confirmation','extension','expiring','expired'] as const){
    await sendPermitEmail(kind,permit,settings,1234,`${kind}:test`);
    expect(received.key).toBe(`${kind}:test`);
    expect(received.body.html).toContain('&lt;script&gt;');expect(received.body.html).not.toContain('<script>');
    expect(received.body.html).toContain('Hotel &amp; Spa');
    expect(received.body.text).toContain('$12.34');expect(received.body.text).toContain('1:00 PM EST');
    expect(received.body.text).toMatch(/https:\/\/parking.example\/p\/00000000-0000-4000-8000-000000000001\.[\w-]{43}/);
  }
});
test('missing either mail configuration value fails explicitly',async()=>{
  vi.stubEnv('RESEND_API_KEY','');
  await expect(sendPermitEmail('confirmation',permit,settings,0,'missing')).rejects.toThrow('RESEND_API_KEY');
  vi.stubEnv('RESEND_API_KEY','re_test');vi.stubEnv('EMAIL_FROM','');
  await expect(sendPermitEmail('confirmation',permit,settings,0,'missing')).rejects.toThrow('EMAIL_FROM');
});
