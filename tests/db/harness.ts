import EmbeddedPostgres from 'embedded-postgres';
import { runMigration } from '../../scripts/setup-supabase';
import { Pool } from 'pg';
import { createServer } from 'node:net';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Every test database also holds properties 101 to 103. Each has a full lot, a paid order and an email
 * due now, all on the same plate and email as property 1's tests use, so a query or function that is not
 * limited to its property changes what property 1's tests see. Safe to rerun; call it after a reset.
 */
export async function seedOtherProperties(pool: Pool) {
  await pool.query(`
    INSERT INTO properties(id, slug, name, timezone)
      SELECT n, 'other-' || n, 'Other ' || n, 'America/Los_Angeles' FROM generate_series(101, 103) n
      ON CONFLICT (id) DO NOTHING;
    INSERT INTO settings SELECT (jsonb_populate_record(s, jsonb_build_object('id', n, 'property_id', n, 'capacity', 1))).*
      FROM settings s, generate_series(101, 103) n WHERE s.property_id = 1
      ON CONFLICT DO NOTHING;
    WITH added AS (
      INSERT INTO permits(property_id, room, plate, make, color, email, mode, status, source, starts_at, ends_at)
        SELECT n, '', 'ABC123', 'Test', '', 'guest@example.com', 'hourly', 'active', 'manual', now(), now() + interval '20 minutes'
        FROM generate_series(101, 103) n WHERE NOT EXISTS (SELECT 1 FROM permits WHERE property_id = n)
        RETURNING id, property_id, ends_at
    ), paid AS (
      INSERT INTO orders(property_id, permit_id, kind, method, quantity, mode, unit_rate_cents, amount_cents, new_ends_at, status, paid_at)
        SELECT property_id, id, 'initial', 'offline', 1, 'hourly', 300, 300, ends_at, 'paid', now() FROM added
    )
    INSERT INTO notifications(property_id, permit_id, kind, dedupe_key)
      SELECT property_id, id, 'expiring', 'other-property:' || id FROM added;`);
}

export async function startDatabase(beforeMigration?: string) {
  // Linux installs omit this optional package, so resolve it only at runtime.
  const windowsPackage = '@embedded-postgres/windows-x64';
  const windows: { initdb: string; postgres: string; pg_ctl: string } | undefined =
    process.platform === 'win32' ? await import(windowsPackage) : undefined;
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No TCP port'));
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
  const directory = await mkdtemp(join(tmpdir(), 'avant-db-'));
  const data = join(directory, 'data');
  const exec = promisify(execFile);
  let database: EmbeddedPostgres | undefined;
  let windowsStarted = false;
  // ownerPool runs migrations, seeding and anything that needs the table owner.
  const ownerPool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password: 'test-only', database: 'postgres', max: 40,
    options: '-c app.property_id=1' });
  let pool = ownerPool;
  // The pool emits 'error' when Postgres closes a connection it is still holding. With no listener, Node throws
  // it as an uncaught exception, which failed CI after every test had passed. That is expected while stopping and a bug at any other time.
  let stopping = false;
  ownerPool.on('error', (error) => { if (!stopping) throw error; });
  const stop = async () => {
    stopping = true;
    if (pool !== ownerPool) await pool.end();
    await ownerPool.end();
    try {
      if (windows && windowsStarted) {
        await exec(windows.pg_ctl, ['stop', '-D', data, '-m', 'immediate', '-w']);
      } else {
        await database?.stop();
      }
    // Windows can hold the stopped server's files for a moment; rm retries EBUSY and EPERM.
    } finally { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  };
  // Disposable clusters do not need initdb to synchronize every file to disk.
  try {
    if (windows) {
      // The wrapper's Unix root probe needs an OS user lookup unavailable in restricted Windows shells.
      const passwordFile = join(directory, 'password');
      await writeFile(passwordFile, 'test-only\n');
      await exec(windows.initdb, ['-D', data, '-U', 'postgres', '-A', 'password', '--pwfile', passwordFile, '--locale=C', '--no-sync']);
      await rm(passwordFile);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(windows.postgres, ['-D', data, '-h', '127.0.0.1', '-p', String(port)], {
          stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        });
        let startupLog = '';
        const onStartup = (chunk: Buffer) => {
          startupLog += chunk.toString();
          if (startupLog.includes('database system is ready to accept connections')) {
            child.stderr.off('data', onStartup);
            child.stderr.resume();
            resolve();
          }
        };
        child.stderr.on('data', onStartup);
        child.once('error', reject);
        child.once('close', (code) => reject(new Error(`Embedded Postgres exited (${code}): ${startupLog}`)));
      });
      windowsStarted = true;
    } else {
      database = new EmbeddedPostgres({ databaseDir: data, port,
        user: 'postgres', password: 'test-only', persistent: false, initdbFlags: ['--no-sync'], onLog: () => {} });
      await database.initialise();
      await database.start();
    }
    await ownerPool.query(`
      CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
    `);
    const migrations = join(process.cwd(), 'supabase', 'migrations');
    for (const file of (await readdir(migrations)).filter(f => f.endsWith('.sql')).sort()) {
      if (file === beforeMigration) break;
      const migrationClient = await ownerPool.connect();
      try { await runMigration(migrationClient, await readFile(join(migrations, file), 'utf8')); }
      finally { migrationClient.release(); }
    }
    if (!beforeMigration) {
      await seedOtherProperties(ownerPool);
      // pool logs in as a member of parking_app, so a test's own SQL sees property 1's rows only, like the app.
      await ownerPool.query(`
        CREATE ROLE test_fixture LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT IN ROLE parking_app;
        GRANT USAGE ON SCHEMA auth TO test_fixture;
        GRANT ALL ON ALL TABLES IN SCHEMA public, auth TO test_fixture;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO test_fixture;`);
      pool = new Pool({ host: '127.0.0.1', port, user: 'test_fixture', password: 'test-only', database: 'postgres', max: 40,
        options: '-c app.property_id=1' });
      pool.on('error', (error) => { if (!stopping) throw error; });
    }
    return { pool, ownerPool, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
