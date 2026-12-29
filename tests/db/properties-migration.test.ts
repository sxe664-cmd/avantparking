import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test } from 'vitest';
import { applyMigrations } from '../../scripts/setup-supabase';
import { startDatabase } from './harness';

const tables = ['settings', 'mail_account', 'staff', 'permits', 'orders', 'refunds', 'audit_events', 'notifications'];

test('assigns existing parking data to property 1 and preserves legacy booking and migration retries', async () => {
  const baseline = await mkdtemp(join(tmpdir(), 'avant-property-migrations-'));
  try {
    // Apply only migrations through 0015 so the real migration ledger matches an existing installation.
    await cp('supabase/migrations', baseline, {
      recursive: true, filter: file => !file.endsWith('.sql') || basename(file) < '0016',
    });
    const db = await startDatabase('0001_init.sql');
    try {
      const client = await db.pool.connect();
      try {
        await applyMigrations(client, baseline);
        const staffId = '00000000-0000-0000-0000-000000000001';
        await client.query("UPDATE settings SET property_name='Sense28 Parking', timezone='America/Chicago', capacity=12 WHERE id=1");
        await client.query("INSERT INTO staff(user_id,email) VALUES ($1,'staff@example.com')", [staffId]);
        await client.query(`INSERT INTO mail_account(id,login,address,sender_name,password_ciphertext,updated_by)
          VALUES (1,'smtp@example.com','parking@example.com','Sense28 Parking','AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',$1)`, [staffId]);

        const reserve = async (plate: string, migrated = false) => (await client.query<{ permit_id: string; order_id: string }>(`
          SELECT * FROM reserve_guest_permit(NULL,$1,'Toyota',NULL,'guest@example.com','hourly',
            60,300,300,now(),now()+interval '1 hour',now()+interval '36 minutes',NULL${migrated ? ",'2026-12-21'" : ''})`, [plate])).rows[0];
        const settle = async (orderId: string) => {
          const session = `cs_${orderId}`;
          await client.query('UPDATE orders SET stripe_session_id=$2 WHERE id=$1', [orderId, session]);
          return (await client.query('SELECT settle_order($1,$2,$3,300) AS outcome', [orderId, session, `pi_${orderId}`])).rows[0].outcome;
        };
        const reservation = await reserve('OLD123');
        expect(await settle(reservation.order_id)).toBe('activated');
        const { rows: [extension] } = await client.query(`SELECT e.order_id FROM permits p,
          LATERAL reserve_extension(p.id,60,'hourly',300,300,p.ends_at,p.ends_at+interval '1 hour',now()+interval '36 minutes') e
          WHERE p.id=$1`, [reservation.permit_id]);
        expect(await settle(extension.order_id)).toBe('extended');
        const { rows: [refund] } = await client.query('SELECT request_refund($1,100,$2,$3) AS id', [reservation.order_id, 'Partial refund', staffId]);
        await client.query("SELECT finish_refund($1,'succeeded','re_property_test')", [refund.id]);

        // Canonical JSON text preserves every old column, including full timestamp precision.
        // Columns added later (property_id; staff name from 0022) are left out of the comparison.
        const snapshot = async (table: string, migrated = false) => (await client.query<{ data: string }>(`
          SELECT (${migrated ? "to_jsonb(t)-'property_id'-'name'-'reply_to'-'delivery_failed_at'-'lot_name'-'lot_directions'-'terms_version'-'terms_accepted_at'" : 'to_jsonb(t)'}-'property_name'-'hourly_durations'-'hourly_max_hours'-'checkout_time')::text AS data
          FROM ${table} t ORDER BY data`)).rows;
        const before = new Map<string, Awaited<ReturnType<typeof snapshot>>>();
        for (const table of tables) {
          const rows = await snapshot(table);
          expect(rows.length, table).toBeGreaterThan(0);
          before.set(table, rows);
        }

        await applyMigrations(client);
        expect((await client.query('SELECT id,slug,name,timezone,logo,logo_type FROM properties')).rows).toEqual([
          { id: 1, slug: 'sense28', name: 'Sense28', timezone: 'America/Chicago', logo: null, logo_type: null },
        ]);
        for (const table of tables) {
          expect(await snapshot(table, true), table).toEqual(before.get(table));
          expect((await client.query(`SELECT DISTINCT property_id FROM ${table}`)).rows, table).toEqual([{ property_id: 1 }]);
          expect((await client.query(`SELECT is_nullable, column_default FROM information_schema.columns
            WHERE table_schema='public' AND table_name=$1 AND column_name='property_id'`, [table])).rows, table)
            .toEqual([{ is_nullable: 'NO', column_default: 'current_property_id()' }]);
          expect((await client.query(`SELECT 1 FROM pg_constraint c JOIN pg_attribute a
              ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
            WHERE c.contype='f' AND c.conrelid=$1::regclass AND c.confrelid='public.properties'::regclass
              AND a.attname='property_id'`, [`public.${table}`])).rows, table).toHaveLength(1);
        }

        // After migration, parking functions run only as the app's role, like the app itself.
        await client.query('SET ROLE parking_app');
        const booking = await reserve('NEW123', true);
        await client.query('RESET ROLE');
        expect((await client.query('SELECT property_id,status FROM permits WHERE id=$1', [booking.permit_id])).rows)
          .toEqual([{ property_id: 1, status: 'pending' }]);
        expect((await client.query('SELECT property_id,status FROM orders WHERE id=$1', [booking.order_id])).rows)
          .toEqual([{ property_id: 1, status: 'pending' }]);
        expect((await client.query(`INSERT INTO properties(slug,name,timezone)
          VALUES ('second-property','Second Property','America/New_York') RETURNING id`)).rows).toEqual([{ id: 2 }]);

        const migratedTables = [...tables, 'properties', 'parking_schema_migrations'];
        const migrated = new Map<string, Awaited<ReturnType<typeof snapshot>>>();
        for (const table of migratedTables) migrated.set(table, await snapshot(table));
        expect((await client.query("SELECT filename FROM parking_schema_migrations WHERE filename='0025_property_email.sql'")).rows)
          .toEqual([{ filename: '0025_property_email.sql' }]);
        expect((await client.query('SELECT reply_to, delivery_failed_at FROM mail_account')).rows)
          .toEqual([{ reply_to: null, delivery_failed_at: null }]);
        await applyMigrations(client);
        for (const table of migratedTables) expect(await snapshot(table), table).toEqual(migrated.get(table));
      } finally {
        client.release();
      }
    } finally {
      await db.stop();
    }
  } finally {
    await rm(baseline, { recursive: true, force: true });
  }
}, 120_000);

test('refuses to migrate without the settings row and leaves the database unchanged', async () => {
  const baseline = await mkdtemp(join(tmpdir(), 'avant-property-migrations-'));
  try {
    await cp('supabase/migrations', baseline, {
      recursive: true, filter: file => !file.endsWith('.sql') || basename(file) < '0016',
    });
    const db = await startDatabase('0001_init.sql');
    try {
      const client = await db.pool.connect();
      try {
        await applyMigrations(client, baseline);
        await client.query('DELETE FROM settings');
        await expect(applyMigrations(client)).rejects.toThrow(/Settings row 1 is missing/);
        expect((await client.query("SELECT to_regclass('public.properties') AS t")).rows).toEqual([{ t: null }]);
        expect((await client.query("SELECT 1 FROM parking_schema_migrations WHERE filename='0016_properties.sql'")).rows)
          .toHaveLength(0);
      } finally {
        client.release();
      }
    } finally {
      await db.stop();
    }
  } finally {
    await rm(baseline, { recursive: true, force: true });
  }
}, 120_000);
