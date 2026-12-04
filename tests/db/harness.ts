import EmbeddedPostgres from 'embedded-postgres';
import { Pool } from 'pg';
import { createServer } from 'node:net';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export async function startDatabase() {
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
  let database: EmbeddedPostgres | undefined;
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password: 'test-only', database: 'postgres', max: 40 });
  const stop = async () => {
    await pool.end();
    try {
      const stopping = database?.stop();
      // Windows taskkill can hang in restricted shells; pg_ctl shuts down this cluster directly.
      if (database && process.platform === 'win32') {
        const { pg_ctl } = await import('@embedded-postgres/windows-x64');
        await promisify(execFile)(pg_ctl, ['stop', '-D', join(directory, 'data'), '-m', 'immediate', '-w']).catch(() => {});
      }
      await stopping;
    } finally { await rm(directory, { recursive: true, force: true }); }
  };
  try {
    database = new EmbeddedPostgres({ databaseDir: join(directory, 'data'), port,
      user: 'postgres', password: 'test-only', persistent: false, onLog: () => {} });
    await database.initialise();
    await database.start();
    const migrations = join(process.cwd(), 'supabase', 'migrations');
    for (const file of (await readdir(migrations)).filter(f => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(join(migrations, file), 'utf8'));
    }
    return { pool, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
