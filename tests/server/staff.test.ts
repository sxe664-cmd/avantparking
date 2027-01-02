import { saveStripeAccount } from "../../lib/server/stripe-account";
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startDatabase } from '../sqlite/harness';
import { openSql } from '../sqlite/sql';
import { useTestProperty } from '@/lib/db';
import { transaction } from '@/lib/sqlite';
import { reserveExtension, reserveGuestPermit } from '@/lib/server/booking';
import * as refundRecords from '@/lib/server/refund-records';
import { flushIncidents } from '@/lib/server/incidents';
import { cancelPermit, createStaffPermit, getDashboard, listPayments, getPermitDetail, listPermits, refundOrder, staffExtend, updateVehicle } from '../../lib/server/staff';
const staff = '00000000-0000-4000-8000-000000000001';
let db: ReturnType<typeof startDatabase>;
let sql: ReturnType<typeof openSql>;
afterEach(async () => {
  await flushIncidents();
  sql.close();
  db.stop();
  useTestProperty(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  db = startDatabase();
  sql = openSql(db.file);
  useTestProperty(1);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL','https://parking.example');
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => Response.json({id:'we_staff',charges_enabled:true,secret:'whsec_staff',deleted:true})));
  sql.query('INSERT INTO main.staff(user_id,email,property_id) VALUES($1,$2,1)',[staff,'staff@example.com']);
});
async function create(plate='ABC123',amountCents=1000) {
  return createStaffPermit({plate,email:'guest@example.com',mode:'hourly',quantity:60,source:'manual',amountCents},staff);
}

test('parked now filters recent active permits, suppresses replaced overstays and orders by end time', async () => {
  const rows = [];
  for (const plate of ['SOON','LATER','OVER','OLD','REBOOK','REBOOK','UNPAID','CANCEL','VOID']) rows.push(await create(plate));
  const hours = [1,3,-2,-25,-1,2,4,4,4];
  for (let i=0;i<rows.length;i++) sql.query(
    "UPDATE main.permits SET starts_at=at(-172800),ends_at=at($2*3600),created_at=at($3*60) WHERE id=$1 AND property_id=1",
    [rows[i].id,hours[i],i]);
  for (const [i,status] of [[6,'pending'],[7,'cancelled'],[8,'void']] as const)
    sql.query('UPDATE main.permits SET status=$2 WHERE id=$1 AND property_id=1',[rows[i].id,status]);
  expect((await listPermits()).map(p=>p.id)).toEqual([rows[2].id,rows[0].id,rows[5].id,rows[1].id]);
  expect((await listPermits({status:'active'})).map(p=>p.id)).toEqual([rows[0].id,rows[5].id,rows[1].id]);
  expect((await listPermits({status:'all'})).map(p=>p.id)).toEqual(rows.toReversed().map(p=>p.id));
  expect((await listPermits({q:'UNPAID'})).map(p=>p.id)).toEqual([rows[6].id]);
  expect(await listPermits({q:'UNPAID',status:'now'})).toEqual([]);
});

test('cancellation expires every voided Stripe checkout, including a pending extension', async () => {
  vi.stubEnv('MAIL_SECRET_KEY','staff payment encryption secret for tests');
  await saveStripeAccount({secretKey:'sk_test_staff_cancel'},staff);
  vi.stubEnv('STRIPE_API_BASE','http://127.0.0.1:4321');
  const sessions = new Map([['cs_initial','open'],['cs_extension','open'],['cs_replaced','open'],['cs_other','open']]);
  const transport = vi.fn<typeof fetch>().mockImplementation(async (url, request) => {
    const match = /\/checkout\/sessions\/([^/]+)\/expire$/.exec(String(url));
    if (!match || request?.method !== 'POST') throw new Error('Unexpected Stripe request');
    sessions.set(match[1],'expired');
    return Response.json({id:match[1],status:'expired'});
  });
  vi.stubGlobal('fetch',transport);
  const pending = await create('PENDING');
  sql.query("UPDATE main.permits SET status='pending' WHERE id=$1 AND property_id=1",[pending.id]);
  sql.query("UPDATE main.orders SET terms_version='2026-12-21',terms_accepted_at=at(0),method='stripe',status='pending',stripe_session_id='cs_initial' WHERE permit_id=$1 AND property_id=1",[pending.id]);
  const active = await create('ACTIVE');
  const quote = {
    permitId: active.id, quantity: 60, mode: 'hourly' as const, unitRateCents: 300, amountCents: 300,
    previousEndsAt: active.endsAt, newEndsAt: new Date(Date.parse(active.endsAt)+3600000).toISOString(),
    holdUntil: new Date(Date.now()+1800000).toISOString(),
  };
  const extension = transaction(tx => reserveExtension(tx, quote));
  sql.query("UPDATE main.orders SET stripe_session_id='cs_replaced' WHERE id=$1 AND property_id=1",[extension.orderId]);
  const replacement = transaction(tx => reserveExtension(tx, quote));
  sql.query("UPDATE main.orders SET stripe_session_id='cs_extension' WHERE id=$1 AND property_id=1",[replacement.orderId]);
  await cancelPermit(pending.id,'Cancelled by desk',staff);
  await cancelPermit(active.id,'Cancelled by desk',staff);
  expect(Object.fromEntries(sessions)).toEqual({cs_initial:'expired',cs_extension:'expired',cs_replaced:'expired',cs_other:'open'});
  for (const id of [pending.id,active.id]) {
    const detail = (await getPermitDetail(id))!;
    expect(detail.status).toBe('cancelled');
    expect(detail.orders.some(order=>order.status==='pending')).toBe(false);
  }
});

test.each(['unreachable','unconfigured','complete','expired','no session'])(
  'cancellation succeeds with Stripe %s and remains idempotent', async (state) => {
    vi.stubEnv('MAIL_SECRET_KEY','staff payment encryption secret for tests');
    sql.query('DELETE FROM main.stripe_accounts WHERE property_id=1');
    if (state!=='unconfigured') await saveStripeAccount({secretKey:`sk_test_staff_cancel_${state.replaceAll(' ', '_')}`},staff);
    vi.stubEnv('STRIPE_API_BASE','http://127.0.0.1:4321');
    vi.spyOn(console,'error').mockImplementation(()=>{});
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (state==='unreachable') throw new TypeError('Synthetic network failure');
      return Response.json({error:{type:'invalid_request_error',message:`Session is ${state}`}},{status:400});
    });
    vi.stubGlobal('fetch',transport);
    const permit = await create();
    sql.query("UPDATE main.permits SET status='pending' WHERE id=$1 AND property_id=1",[permit.id]);
    sql.query("UPDATE main.orders SET terms_version='2026-12-21',terms_accepted_at=at(0),method='stripe',status='pending',stripe_session_id=$2 WHERE permit_id=$1 AND property_id=1",[permit.id,state==='no session' ? null : 'cs_terminal']);
    await expect(cancelPermit(permit.id,'Cancelled by desk',staff)).resolves.toBeUndefined();
    await expect(cancelPermit(permit.id,'Cancelled by desk',staff)).resolves.toBeUndefined();
    const detail = (await getPermitDetail(permit.id))!;
    expect(detail.status).toBe('cancelled');
    expect(detail.orders[0].status).toBe('void');
    expect(detail.audit.filter(event=>event.action==='cancel')).toHaveLength(1);
    if (state==='no session' || state==='unconfigured') expect(transport).not.toHaveBeenCalled();
    else expect(transport).toHaveBeenCalledTimes(2);
  },
);

test('failed offline refund completion leaves no reservation and the full amount refundable', async () => {
  const permit = await create();
  const detail = (await getPermitDetail(permit.id))!;
  const orderId = detail.orders[0].id;
  vi.spyOn(refundRecords, 'finishRefund').mockImplementationOnce(() => {
    throw Object.assign(new Error('Injected refund completion check failure'), { code: 'SQLITE_CONSTRAINT_CHECK' });
  });
  await expect(refundOrder(orderId,1000,'Return payment',staff)).rejects.toMatchObject({code:'invalid_input'});
  expect((await getPermitDetail(permit.id))!.refunds).toEqual([]);
  expect(await refundOrder(orderId,1000,'Return payment',staff)).toMatchObject({amountCents:1000,status:'succeeded'});
});

test('rejects a paid extension ending in the past without changing the permit, orders or emails', async () => {
  const permit = await create();
  sql.query("UPDATE main.permits SET starts_at=$2,ends_at=$3 WHERE id=$1 AND property_id=1",[
    permit.id,new Date(Date.now()-10800000).toISOString(),new Date(Date.now()-7200000).toISOString(),
  ]);
  const before = (await getPermitDetail(permit.id))!;
  await expect(staffExtend(permit.id,{
    expectedEndsAt:before.endsAt,newEndsAt:new Date(Date.now()-3600000).toISOString(),amountCents:500,note:'Desk extension',
  },staff)).rejects.toMatchObject({issues:[expect.objectContaining({path:['newEndsAt'],message:'New end time must be in the future'})]});
  expect(await getPermitDetail(permit.id)).toEqual(before);
  await staffExtend(permit.id,{
    expectedEndsAt:before.endsAt,newEndsAt:new Date(Date.now()+3600000).toISOString(),amountCents:500,note:'Desk extension',
  },staff);
  const after = (await getPermitDetail(permit.id))!;
  expect(after.orders).toHaveLength(2);
  expect(after.notifications.some(n=>n.kind==='extension')).toBe(true);
});
test('the permit list carries what is left to refund, ignoring failed refunds and unpaid orders', async () => {
  const paid = await create('LISTPAID',1000); const unpaid = await create('LISTVOID',500);
  sql.query("UPDATE main.orders SET status='void' WHERE permit_id=$1 AND property_id=1",[unpaid.id]);
  const order = (await getPermitDetail(paid.id))!.orders[0];
  await refundOrder(order.id,300,'Partial',staff);
  await refundOrder(order.id,400,'Failed',staff);
  sql.query("UPDATE main.refunds SET status='failed' WHERE reason='Failed' AND property_id=1");
  const rows = await listPermits({ status: 'all' });
  expect(rows.find(p=>p.id===paid.id)!.refundableCents).toBe(700);
  expect(rows.find(p=>p.id===unpaid.id)!.refundableCents).toBe(0);
});
test('revenue subtracts only succeeded refunds of paid orders, including refunds on older purchases', async () => {
  const a = await create(); const b = await create('SECOND',2000); const c = await create('THIRD',700);
  const detail = await getPermitDetail(a.id);
  await refundOrder(detail!.orders[0].id,200,'Partial',staff);
  sql.query("UPDATE main.orders SET paid_at=at(-172800) WHERE permit_id=$1 AND property_id=1",[b.id]);
  const old = await getPermitDetail(b.id);
  await refundOrder(old!.orders[0].id,300,'Older purchase',staff);
  sql.query("UPDATE main.orders SET status='refund_due' WHERE permit_id=$1 AND property_id=1",[c.id]);
  const due = await getPermitDetail(c.id);
  await refundOrder(due!.orders[0].id,700,'Late payment',staff);
  // 1000 today - 200 partial - 300 from an older paid order; refund_due contributes zero.
  expect((await getDashboard()).revenueTodayCents).toBe(500);
});

test('collected totals exclude pending and failed refunds and unpaid orders in every period', async () => {
  const paid = await create('COLLECT', 2000);
  const order = (await getPermitDetail(paid.id))!.orders[0];
  await refundOrder(order.id, 200, 'Succeeded collection refund', staff);
  for (const [status, amount] of [['pending', 300], ['failed', 400]] as const) {
    const refund = await refundOrder(order.id, amount, `Collection ${status}`, staff);
    sql.query('UPDATE main.refunds SET status=$2 WHERE id=$1 AND property_id=1', [refund.id, status]);
  }
  for (const status of ['pending', 'void', 'refund_due']) {
    const unpaid = await create(`BAD${status.replace('_', '')}`.slice(0,8), 500);
    // Retain a timestamp to prove status, rather than a missing date, excludes the order.
    sql.query('UPDATE main.orders SET status=$2 WHERE permit_id=$1 AND property_id=1', [unpaid.id, status]);
  }
  expect(await getDashboard()).toMatchObject({ revenueTodayCents: 1800, revenueWeekCents: 1800, revenueThirtyDaysCents: 1800, revenueMonthCents: 1800 });
  expect((await listPayments()).find(payment => payment.id === order.id)).toMatchObject({ amountCents: 2000, refundedCents: 200 });
});
test('capacity counts distinct permits and clamps available when capacity is reduced', async () => {
  await create();
  transaction(tx => reserveGuestPermit(tx, {
    plate: 'HELD', make: 'Test', email: 'hold@example.com', mode: 'hourly', quantity: 120,
    unitRateCents: 300, amountCents: 600, startsAt: tx.now,
    endsAt: new Date(Date.parse(tx.now)+7200000).toISOString(),
    holdUntil: new Date(Date.parse(tx.now)+1800000).toISOString(), termsVersion: '2026-12-21',
  }));
  expect(await getDashboard()).toMatchObject({activeCount:1,held:1,available:18});
  sql.query('UPDATE main.settings SET capacity=1 WHERE property_id=1');
  expect((await getDashboard()).available).toBe(0);
});
test('search is isolated, literal wildcards are escaped, plates normalized, expired derived', async () => {
  const permit = await create();
  expect(await listPermits({q:"' OR true --"})).toHaveLength(0);
  expect(await listPermits({q:'%'})).toHaveLength(0);
  expect(await listPermits({q:'_'})).toHaveLength(0);
  expect(await listPermits({q:'ab-c 123'})).toHaveLength(1);
  sql.query("UPDATE main.permits SET plate='LEGACY123',starts_at=at(-7200),ends_at=at(-3600) WHERE id=$1 AND property_id=1",[permit.id]);
  expect(await getPermitDetail(permit.id)).toMatchObject({plate:'LEGACY123'});
  expect(await listPermits({q:'legacy-123'})).toHaveLength(1);
  expect(await listPermits({status:'expired'})).toHaveLength(1);
  expect(await listPermits({status:'active'})).toHaveLength(0);
});
test('refund bound prevents overspending and vehicle correction has before/after audit', async () => {
  const p = await create(); const detail = await getPermitDetail(p.id);
  await refundOrder(detail!.orders[0].id,800,'Partial',staff);
  await expect(refundOrder(detail!.orders[0].id,201,'Too much',staff)).rejects.toMatchObject({code:'over_refund'});
  await updateVehicle(p.id,{plate:'new-123',make:'Ford'},staff);
  const updated = await getPermitDetail(p.id);
  expect(updated!.plate).toBe('NEW123');
  expect(updated!.audit.find(a=>a.action==='vehicle_update')!.details).toMatchObject({before:{plate:'ABC123'},after:{plate:'NEW123'}});
  await cancelPermit(p.id,'Left',staff); await cancelPermit(p.id,'Left',staff);
  expect((await getPermitDetail(p.id))!.audit.filter(a=>a.action==='cancel')).toHaveLength(1);
});



test.each(["America/Los_Angeles", "Asia/Tokyo"])("collected periods use calendar midnights in %s and subtract refunds", async timezone => {
  sql.query("UPDATE main.settings SET timezone=$1 WHERE property_id=1", [timezone]);
  const offsets = [0, 6, 6, 29, 29];
  const justBefore = [false, false, true, false, true];
  let monthPaid = 0;
  for (let i=0;i<offsets.length;i++) {
    const permit = await create(`PERIOD${i}`,1000);
    const today = formatInTimeZone(new Date(), timezone, 'yyyy-MM-dd');
    const day = new Date(Date.parse(today)-offsets[i]*86400000).toISOString().slice(0,10);
    const midnight = fromZonedTime(day+'T00:00:00', timezone).getTime();
    const paidAt = new Date(midnight-(justBefore[i] ? 1000 : 0));
    sql.query('UPDATE main.orders SET paid_at=$2 WHERE permit_id=$1 AND property_id=1', [permit.id, paidAt.toISOString()]);
    if (formatInTimeZone(paidAt, timezone, 'yyyy-MM') === today.slice(0,7)) monthPaid+=1000;
    if (i===0) await refundOrder((await getPermitDetail(permit.id))!.orders[0].id,200,'Period refund',staff);
  }
  expect(await getDashboard()).toMatchObject({revenueTodayCents:800,revenueWeekCents:1800,revenueThirtyDaysCents:3800,revenueMonthCents:monthPaid-200});
});
