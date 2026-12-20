import EmbeddedPostgres from 'embedded-postgres';
import { Pool } from 'pg';
import { createServer } from 'node:net';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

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
  // Tests that call SQL directly work on property 1, as the app does for Sense28.
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password: 'test-only', database: 'postgres', max: 40,
    options: '-c app.property_id=1' });
  // The pool emits 'error' when Postgres closes a connection it is still holding. With no listener, Node throws
  // it as an uncaught exception, which failed CI after every test had passed. That is expected while stopping and a bug at any other time.
  let stopping = false;
  pool.on('error', (error) => { if (!stopping) throw error; });
  const stop = async () => {
    stopping = true;
    await pool.end();
    try {
      if (windows && windowsStarted) {
        await exec(windows.pg_ctl, ['stop', '-D', data, '-m', 'immediate', '-w']);
      } else {
        await database?.stop();
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  };
  try {
    if (windows) {
      // The wrapper's Unix root probe needs an OS user lookup unavailable in restricted Windows shells.
      const passwordFile = join(directory, 'password');
      await writeFile(passwordFile, 'test-only\n');
      await exec(windows.initdb, ['-D', data, '-U', 'postgres', '-A', 'password', '--pwfile', passwordFile, '--locale=C']);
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
        user: 'postgres', password: 'test-only', persistent: false, onLog: () => {} });
      await database.initialise();
      await database.start();
    }
    await pool.query(`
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
      await pool.query(await readFile(join(migrations, file), 'utf8'));
    }
    return { pool, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
