import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client, type ClientBase, type Pool } from 'pg';
import { connectionOptions } from './setup-supabase';

type PropertyInput = { slug: string; name: string; timezone: string };

export function parseProperty(args: string[]): PropertyInput {
  if (args.length !== 3) throw new Error('Usage: npm run property:add -- <slug> "<property name>" <timezone>');
  const [slug, name, timezone] = args;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new Error('Use lowercase letters and numbers separated by single hyphens for the property slug.');
  if (['staff', 'api', 'p'].includes(slug)) throw new Error(`The slug "${slug}" is reserved. Choose another.`);
  if (!name.trim() || name.trim().length > 160) throw new Error('Enter a property name of 1 to 160 characters.');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    if (/^[+-]/.test(timezone)) throw new Error('Offset is not a timezone name.');
  } catch {
    throw new Error('Enter an IANA timezone, such as America/New_York.');
  }
  return { slug, name: name.trim(), timezone };
}

export async function addProperty(client: ClientBase | Pool, input: PropertyInput): Promise<'created' | 'unchanged'> {
  const { slug, name, timezone } = parseProperty([input.slug, input.name, input.timezone]);
  const added = await client.query(`INSERT INTO public.properties(slug,name,timezone) VALUES ($1,$2,$3)
    ON CONFLICT (slug) DO NOTHING RETURNING id`, [slug, name, timezone]);
  if (added.rowCount) return 'created';
  const { rows: [property] } = await client.query('SELECT name,timezone FROM public.properties WHERE slug=$1', [slug]);
  if (property?.name === name && property.timezone === timezone) return 'unchanged';
  throw new Error(`A property with slug "${slug}" already exists with different details.`);
}

async function main() {
  const input = parseProperty(process.argv.slice(2));
  if (existsSync('.env.local')) process.loadEnvFile('.env.local');
  const client = new Client(connectionOptions(process.env));
  try {
    await client.connect();
    const outcome = await addProperty(client, input);
    console.log(outcome === 'created' ? `Added ${input.name}.` : `${input.name} already exists with these details.`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not add the property. Check database access and run database setup first.');
    process.exitCode = 1;
  });
}
