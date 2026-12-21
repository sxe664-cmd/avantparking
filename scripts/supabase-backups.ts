import { z } from 'zod';

const backupStatus = z.object({
  pitr_enabled: z.boolean(),
  walg_enabled: z.boolean(),
  backups: z.array(z.object({
    status: z.string(),
    is_physical_backup: z.boolean(),
    inserted_at: z.string(),
  })),
});

export async function backupProblem(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const token = env.SUPABASE_ACCESS_TOKEN?.trim();
  if (!token) return 'Create a personal access token in Supabase Account > Access Tokens and put it in .env.local as SUPABASE_ACCESS_TOKEN.';

  const ref = URL.parse(env.NEXT_PUBLIC_SUPABASE_URL ?? '')?.hostname.match(/^(?:db\.)?([\w-]+)\.supabase\.co$/)?.[1];
  if (!ref) return 'Set NEXT_PUBLIC_SUPABASE_URL in .env.local to your Supabase project URL.';

  const unavailable = 'Could not check backups in Supabase, so try again before going live.';
  try {
    const response = await fetchImpl(`https://api.supabase.com/v1/projects/${ref}/database/backups`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 401 || response.status === 403) {
      return 'Supabase rejected the access token, so replace SUPABASE_ACCESS_TOKEN in .env.local with a valid personal access token.';
    }
    if (response.status === 404) {
      return 'Supabase could not find the project for this token, so check your project URL and access token in .env.local.';
    }
    if (!response.ok) return unavailable;

    const result = backupStatus.safeParse(await response.json());
    if (!result.success) return unavailable;
    const { pitr_enabled, backups } = result.data;
    // Older projects keep logical backups without WAL-G; any completed backup is a restore point.
    if (pitr_enabled || backups.some(backup => backup.status === 'COMPLETED')) {
      return undefined;
    }
    return 'Enable database backups in your Supabase project and wait for a backup to complete or enable Point-in-Time Recovery before going live.';
  } catch {
    return unavailable;
  }
}
