import { afterAll, beforeAll, expect, test } from 'vitest';
import { startDatabase } from './harness';

let db: Awaited<ReturnType<typeof startDatabase>>;
let outcome: string;
let payment: { status: string; expired: boolean; confirmations: number };
let autoRefund: { amount_cents: number; status: string } | undefined;
let refundTotal: number;
let automaticRefundAfterLinking: string | null;

beforeAll(async () => {
  db = await startDatabase();
  await db.pool.query('UPDATE settings SET capacity=1 WHERE id=1');
  const { permit_id, order_id } = (await db.pool.query(`
    SELECT * FROM reserve_permit('101','EARLY1','','','guest@example.com','overnight',1,2000,2000,
      now()-interval '1 minute',now()+interval '1 second',now()+interval '36 minutes','2026-12-21')
  `)).rows[0];
  await db.pool.query("UPDATE orders SET stripe_session_id='cs_early' WHERE id=$1", [order_id]);
  await db.pool.query('SELECT pg_sleep(1.1)');
  const { coverage_ended, hold_live } = (await db.pool.query(`
    SELECT new_ends_at<=now() AS coverage_ended, hold_expires_at>now() AS hold_live FROM orders WHERE id=$1
  `, [order_id])).rows[0];
  expect({ coverage_ended, hold_live }).toEqual({ coverage_ended: true, hold_live: true });

  outcome = (await db.pool.query("SELECT settle_order($1,'cs_early','pi_early',2000) AS outcome", [order_id])).rows[0].outcome;
  payment = (await db.pool.query(`
    SELECT o.status, p.ends_at<=now() AS expired,
      (SELECT count(*)::int FROM notifications WHERE permit_id=p.id AND kind='confirmation') AS confirmations
    FROM orders o JOIN permits p ON p.id=o.permit_id WHERE o.id=$1 AND p.id=$2
  `, [order_id, permit_id])).rows[0];

  await db.pool.query('UPDATE settings SET capacity=2 WHERE id=1');
  const { user_id: staffId } = (await db.pool.query(`
    INSERT INTO staff(user_id,email) VALUES (gen_random_uuid(),'desk@example.com') RETURNING user_id
  `)).rows[0];
  const cancelled = (await db.pool.query(`
    SELECT * FROM reserve_permit('102','CANCEL1','','','cancelled@example.com','hourly',60,300,300,
      now(),now()+interval '1 hour',now()+interval '36 minutes','2026-12-21')
  `)).rows[0];
  await db.pool.query("UPDATE orders SET stripe_session_id='cs_cancelled' WHERE id=$1", [cancelled.order_id]);
  await db.pool.query("SELECT cancel_permit($1,'Cancelled before payment assignment',$2)", [cancelled.permit_id, staffId]);
  const late = (await db.pool.query(`
    SELECT settle_order($1,'cs_cancelled','pi_cancelled',300) AS outcome
  `, [cancelled.order_id])).rows[0];
  expect(late.outcome).toBe('refund_due');
  const { id: staffRefund } = (await db.pool.query(`
    SELECT request_refund($1,100,'Partial staff refund',$2) AS id
  `, [cancelled.order_id, staffId])).rows[0];
  await db.pool.query("SELECT finish_refund($1,'succeeded','re_staff_partial')", [staffRefund]);
  autoRefund = (await db.pool.query(
    'SELECT amount_cents,status FROM ensure_auto_refund($1)', [cancelled.order_id],
  )).rows[0];
  refundTotal = (await db.pool.query(`
    SELECT sum(amount_cents)::int AS total FROM refunds WHERE order_id=$1 AND status IN ('succeeded','pending')
  `, [cancelled.order_id])).rows[0].total;
  await db.pool.query(`
    SELECT finish_refund(id,'pending','re_auto_pending') FROM refunds WHERE order_id=$1 AND staff_id IS NULL
  `, [cancelled.order_id]);
  automaticRefundAfterLinking = (await db.pool.query('SELECT id FROM ensure_auto_refund($1)', [cancelled.order_id])).rows[0].id;
});

afterAll(async () => { if (db) await db.stop(); });

test('refunds a checkout paid after its quoted coverage has ended', () => {
  expect({ outcome, ...payment }).toEqual({
    outcome: 'refund_due', status: 'refund_due', expired: true, confirmations: 0,
  });
});

test('automatically refunds the remainder after a staff partial refund wins the race', () => {
  expect({ autoRefund, refundTotal }).toEqual({
    autoRefund: { amount_cents: 200, status: 'pending' }, refundTotal: 300,
  });
});

test('does not reserve another refund when succeeded and pending amounts cover the payment', () => {
  expect(automaticRefundAfterLinking).toBeNull();
});
