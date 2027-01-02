import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isPropertySlug } from '../lib/property-slug';
import { addProperty } from '../lib/server/property-records';
import { closeDatabase, openDatabase, transactionAcrossProperties } from '../lib/sqlite';

type PropertyInput = { slug: string; name: string; timezone: string; logo?: { bytes: Buffer; type: string } };

export function parseProperty(args: string[]): PropertyInput {
  if (args.length !== 3 && !(args.length === 5 && args[3] === '--logo')) throw new Error('Usage: npm run property:add -- <slug> "<property name>" <timezone> [--logo <file>]');
  const [slug, name, timezone] = args;
  if (!isPropertySlug(slug)) throw new Error('Use an unreserved property slug of 1 to 63 lowercase letters and numbers separated by single hyphens.');
  if (!name.trim() || name.trim().length > 160) throw new Error('Enter a property name of 1 to 160 characters.');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    if (/^[+-]/.test(timezone)) throw new Error('Offset is not a timezone name.');
  } catch {
    throw new Error('Enter an IANA timezone, such as America/New_York.');
  }
  return { slug, name: name.trim(), timezone, ...(args.length === 5 ? { logo: readLogo(args[4]) } : {}) };
}

function readLogo(file: string): { bytes: Buffer; type: string } {
  const bytes = readFileSync(file);
  if (bytes.length > 262144) throw new Error('The logo must be no larger than 256 KB.');
  let type: string;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) type = 'image/png';
  else if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) type = 'image/jpeg';
  else if (bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF')) && bytes.subarray(8, 12).equals(Buffer.from('WEBP'))) type = 'image/webp';
  else throw new Error('Choose a PNG, JPEG or WebP logo.');
  return { bytes, type };
}

async function main() {
  const input = parseProperty(process.argv.slice(2));
  if (existsSync('.env.local')) process.loadEnvFile('.env.local');
  const file = process.env.DATABASE_FILE;
  if (!file) throw new Error('DATABASE_FILE is required.');
  openDatabase(file);
  try {
    const outcome = transactionAcrossProperties(tx => addProperty(tx, input));
    console.log(outcome === 'created' ? `Added ${input.name}.` : input.logo ? `Saved the logo for ${input.slug}.` : `${input.name} already exists with these details.`);
  } finally {
    closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not add the property. Check database access and run database setup first.');
    process.exitCode = 1;
  });
}
