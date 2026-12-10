import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { responseShape } from './provider-shape';
import { authShapeDirectory, createAuthProbes } from './supabase-auth-probes';
import { recordStripeSamples, stripeShapeDirectory } from './stripe-probes';

async function saveShape(directory: URL, endpoint: string, samples: unknown[]) {
  await mkdir(directory, { recursive: true });
  await writeFile(new URL(`${endpoint}.shape.txt`, directory), `${responseShape(...samples).join('\n')}\n`);
}

async function recordAuth(env: ReturnType<typeof parseEnv>) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? '';
  const publicKey = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() || env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(url) || !publicKey || !secretKey) {
    throw new Error('Set the hosted Supabase project URL, publishable or anon key, and SUPABASE_SECRET_KEY in .env.local.');
  }

  const probes = createAuthProbes(url, publicKey, secretKey);
  const responses = new Map<string, unknown>();
  try {
    for (const [endpoint, probe] of Object.entries(probes.responses)) {
      responses.set(endpoint, await probe());
    }
  } finally {
    await probes.removeUser();
  }
  for (const [endpoint, response] of responses) {
    await saveShape(authShapeDirectory, endpoint, [response]);
  }
  console.log('Recorded Supabase Auth shapes in tests/contracts/supabase-auth.');
}

async function record() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--stripe')) {
    throw new Error('Run with --stripe to record Stripe shapes or without arguments to record Supabase Auth.');
  }
  const env = await readFile('.env.local', 'utf8').then(parseEnv).catch(() => {
    throw new Error('Could not read .env.local.');
  });
  if (args[0] !== '--stripe') return recordAuth(env);

  const key = env.STRIPE_SECRET_KEY?.trim() ?? '';
  if (!/^(sk|rk)_test_\S+$/.test(key)) {
    throw new Error('Set STRIPE_SECRET_KEY to a Stripe test secret or restricted key in .env.local.');
  }
  if (env.STRIPE_API_BASE !== undefined || process.env.STRIPE_API_BASE !== undefined) {
    throw new Error('Unset STRIPE_API_BASE in .env.local and in the environment to record Stripe shapes.');
  }
  await recordStripeSamples(key, async (endpoint, samples) => {
    if (samples.length === 0) {
      console.log(`Skipped Stripe ${endpoint} because no matching samples were available.`);
      return;
    }
    await saveShape(stripeShapeDirectory, endpoint, samples);
    console.log(`Recorded Stripe ${endpoint}.`);
  });
}

record().catch((error: unknown) => {
  console.error('Could not record provider shapes:', error instanceof Error ? error.message : 'Unknown failure.');
  process.exitCode = 1;
});
