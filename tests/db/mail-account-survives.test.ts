import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { applyMigrations } from '../../scripts/setup-supabase';
import { startDatabase } from './harness';

test('preserves the saved Brevo account across migrations after 0013', async () => {
  const migrations = join(process.cwd(), 'supabase', 'migrations');
  const baseline = await mkdtemp(join(tmpdir(), 'avant-brevo-migrations-'));
  try {
    for (const file of await readdir(migrations)) {
      if (file.endsWith('.sql') && file <= '0013_brevo_sender.sql') {
        await copyFile(join(migrations, file), join(baseline, file));
      }
    }

    const db = await startDatabase('0001_init.sql');
    try {
      const client = await db.pool.connect();
      try {
        await applyMigrations(client, baseline);
        const columns = 'id, login, address, sender_name, password_ciphertext, updated_by, updated_at::text';
        const { rows: [saved] } = await client.query(`
          INSERT INTO public.mail_account (id, address, login, sender_name, password_ciphertext, updated_by)
          VALUES (1, $1, $2, $3, $4, $5)
          RETURNING ${columns}
        `, [
          'parking@example.com', 'smtp-login@example.com', 'Avant Parking',
          'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=', '00000000-0000-0000-0000-000000000001',
        ]);

        await applyMigrations(client, migrations);
        const { rows } = await client.query(`SELECT ${columns} FROM public.mail_account WHERE id = 1`);
        expect(rows, 'A migration after 0013 changed or removed the saved Brevo account; staff would have to set up email again. Migrate the row instead of deleting it.')
          .toEqual([saved]);
      } finally {
        client.release();
      }
    } finally {
      await db.stop();
    }
  } finally {
    await rm(baseline, { recursive: true, force: true });
  }
});
