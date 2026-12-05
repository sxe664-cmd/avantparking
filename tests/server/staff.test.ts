import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { startDatabase } from '../db/harness';
let database: Awaited<ReturnType<typeof startDatabase>>;
vi.mock('../../lib/db', async (original) => ({ ...await original<typeof import('../../lib/db')>(), query: async (text: string, params: unknown[]) => {
  const { rows } = await database.pool.query(text, params);
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_,c: string)=>c.toUpperCase()), value instanceof Date ? value.toISOString() : value])));
} }));
import { cancelPermit, createStaffPermit, getDashboard, getPermitDetail, listPermits, refundOrder, updateVehicle } from '../../lib/server/staff';
const staff = '00000000-0000-4000-8000-000000000001';
beforeAll(async () => { database = await startDatabase(); },120000);
afterAll(async () => { if (database) await database.stop(); },30000);
beforeEach(async () => {
  await database.pool.query('TRUNCATE notifications,audit_events,refunds,orders,permits,staff CASCADE');
  await database.pool.query('INSERT INTO staff VALUES($1,$2)',[staff,'staff@example.com']);
  await database.pool.query('UPDATE settings SET capacity=20');
});
async function create(plate='ABC123',amountCents=1000) {
  return createStaffPermit({plate,room:'101',email:'guest@example.com',mode:'hourly',quantity:60,source:'manual',amountCents},staff);
}
test('revenue subtracts only succeeded refunds of paid orders, including refunds on older purchases', async () => {
  const a = await create(); const b = await create('SECOND',2000); const c = await create('THIRD',700);
  const detail = await getPermitDetail(a.id);
  await refundOrder(detail!.orders[0].id,200,'Partial',staff);
  await database.pool.query("UPDATE orders SET paid_at=now()-interval '2 days' WHERE permit_id=$1",[b.id]);
  const old = await getPermitDetail(b.id);
  await refundOrder(old!.orders[0].id,300,'Older purchase',staff);
  await database.pool.query("UPDATE orders SET status='refund_due' WHERE permit_id=$1",[c.id]);
  const due = await getPermitDetail(c.id);
  await refundOrder(due!.orders[0].id,700,'Late payment',staff);
  // 1000 today - 200 partial - 300 from an older paid order; refund_due contributes zero.
  expect((await getDashboard()).revenueTodayCents).toBe(500);
});
test('capacity counts distinct permits and clamps available when capacity is reduced', async () => {
  await create();
  await database.pool.query("SELECT reserve_permit('2','HELD','','','hold@example.com','hourly',120,300,600,now(),now()+interval '2 hours',now()+interval '30 minutes')");
  expect(await getDashboard()).toMatchObject({activeCount:1,held:1,available:18,expiringSoon:1});
  await database.pool.query('UPDATE settings SET capacity=1');
  expect((await getDashboard()).available).toBe(0);
});
test('search is isolated, literal wildcards are escaped, plates normalized, expired derived', async () => {
  const permit = await create();
  expect(await listPermits({q:"' OR true --"})).toHaveLength(0);
  expect(await listPermits({q:'%'})).toHaveLength(0);
  expect(await listPermits({q:'_'})).toHaveLength(0);
  expect(await listPermits({q:'ab-c 123'})).toHaveLength(1);
  await database.pool.query("UPDATE permits SET plate='LEGACY123',starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[permit.id]);
  expect(await getPermitDetail(permit.id)).toMatchObject({plate:'LEGACY123'});
  expect(await listPermits({q:'legacy-123'})).toHaveLength(1);
  expect(await listPermits({status:'expired'})).toHaveLength(1);
  expect(await listPermits({status:'active'})).toHaveLength(0);
});
test('refund bound prevents overspending and vehicle correction has before/after audit', async () => {
  const p = await create(); const detail = await getPermitDetail(p.id);
  await refundOrder(detail!.orders[0].id,800,'Partial',staff);
  await expect(refundOrder(detail!.orders[0].id,201,'Too much',staff)).rejects.toMatchObject({code:'over_refund'});
  await updateVehicle(p.id,{plate:'new-123',make:'Ford',color:'Blue'},staff);
  const updated = await getPermitDetail(p.id);
  expect(updated!.plate).toBe('NEW123');
  expect(updated!.audit.find(a=>a.action==='vehicle_update')!.details).toMatchObject({before:{plate:'ABC123'},after:{plate:'NEW123'}});
  await cancelPermit(p.id,'Left',staff); await cancelPermit(p.id,'Left',staff);
  expect((await getPermitDetail(p.id))!.audit.filter(a=>a.action==='cancel')).toHaveLength(1);
});
