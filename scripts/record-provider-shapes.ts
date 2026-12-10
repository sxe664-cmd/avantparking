import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { responseShape } from './provider-shape';
import { authShapeDirectory, createAuthProbes } from './supabase-auth-probes';

async function record() {
  const env = await readFile('.env.local', 'utf8').then(parseEnv).catch(() => {
    throw new Error('Could not read .env.local.');
  });
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? '';
  const publicKey = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() || env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(url) || !publicKey || !secretKey) {
    throw new Error('Set the hosted Supabase project URL, publishable or anon key, and SUPABASE_SECRET_KEY in .env.local.');
  }

  const probes = createAuthProbes(url, publicKey, secretKey);
  const shapes = new Map<string, string[]>();
  try {
    for (const [endpoint, probe] of Object.entries(probes.responses)) {
      shapes.set(endpoint, responseShape(await probe()));
    }
  } finally {
    await probes.removeUser();
  }

  await mkdir(authShapeDirectory, { recursive: true });
  for (const [endpoint, shape] of shapes) {
    await writeFile(new URL(`${endpoint}.shape.txt`, authShapeDirectory), `${shape.join('\n')}\n`);
  }
  console.log('Recorded Supabase Auth shapes in tests/contracts/supabase-auth.');
}

record().catch((error: unknown) => {
  console.error('Could not record Supabase Auth shapes:', error instanceof Error ? error.message : 'Unknown failure.');
  process.exitCode = 1;
});
