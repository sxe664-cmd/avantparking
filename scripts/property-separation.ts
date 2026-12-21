import type { ClientBase } from 'pg';

// The database design that keeps each property's rows apart. tests/db/property-scoping.test.ts holds the
// running database to it after migrations, and the migration rehearsal holds production to it, so both
// check one rule. Every problem names a table, function or role, never a stored value.
export const APP_ROLE = 'parking_app';
// Infrastructure tables written by the server itself, never through parking_app.
export const UNSCOPED_TABLES: Record<string, string> = {
  incident_alert_limits: 'alert repeat limits, keyed by property_id explicitly',
  parking_schema_migrations: 'migration ledger, written only by the setup script',
};
// The body of current_property_id() from 0018. A change to it must change this line too.
const CURRENT_PROPERTY_SOURCE = `DECLARE property integer := nullif(current_setting('app.property_id', true), '')::integer; BEGIN IF property IS NULL THEN RAISE EXCEPTION 'No property is set for this database request.' USING ERRCODE = '42501'; END IF; RETURN property; END`;
const exactPolicy = (column: string) =>
  `* (${column} = ( SELECT current_property_id() AS current_property_id)) (${column} = ( SELECT current_property_id() AS current_property_id))`;

export async function separationProblems(client: ClientBase): Promise<string[]> {
  const rows = async (sql: string) => (await client.query(sql)).rows;
  const problems: string[] = [];

  const role = await rows(`SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname='${APP_ROLE}'`);
  if (JSON.stringify(role) !== JSON.stringify([{ rolsuper: false, rolbypassrls: false, rolcanlogin: false }])) {
    problems.push(`${APP_ROLE} can bypass row level security or log in`);
  }

  for (const t of await rows(`SELECT c.relname, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default
      FROM pg_class c LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='property_id' AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND c.relname<>'properties' ORDER BY 1`)) {
    if (!(t.relname in UNSCOPED_TABLES) && !(t.attnotnull && t.default === 'current_property_id()')) {
      problems.push(`${t.relname} does not take property_id from the request`);
    }
  }

  for (const t of await rows(`SELECT c.relname, c.relrowsecurity, array_agg(p.polcmd::text || ' ' || pg_get_expr(p.polqual, p.polrelid)
        || ' ' || pg_get_expr(p.polwithcheck, p.polrelid)) FILTER (WHERE p.oid IS NOT NULL) AS policies,
        has_table_privilege('${APP_ROLE}', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS reachable
      FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid=c.oid
      WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' GROUP BY c.oid, 1, 2 ORDER BY 1`)) {
    if (t.relname in UNSCOPED_TABLES) {
      if (t.reachable) problems.push(`${APP_ROLE} can reach ${t.relname}`);
      continue;
    }
    const expected = [exactPolicy(t.relname === 'properties' ? 'id' : 'property_id')];
    if (!t.relrowsecurity || JSON.stringify(t.policies) !== JSON.stringify(expected)) {
      problems.push(`${t.relname} does not have exactly the property policy with row level security on`);
    }
  }

  for (const link of await rows(`SELECT c.conname FROM pg_constraint c
      WHERE c.contype='f' AND c.connamespace='public'::regnamespace AND c.confrelid<>'public.properties'::regclass
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id')
        AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id' AND a.attnum=ANY(c.conkey))
      ORDER BY 1`)) problems.push(`link ${link.conname} does not include property_id`);

  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef ORDER BY 1`)) {
    problems.push(`${fn.proname} runs with its owner's rights`);
  }
  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosrc ~* '\\mid\\s*=\\s*1\\M' ORDER BY 1`)) {
    problems.push(`${fn.proname} reads a fixed row by id 1`);
  }
  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND NOT has_function_privilege('${APP_ROLE}', oid, 'EXECUTE') ORDER BY 1`)) {
    problems.push(`${APP_ROLE} cannot run ${fn.proname}`);
  }
  const scope = await rows(`SELECT trim(regexp_replace(prosrc, '\\s+', ' ', 'g')) AS source, provolatile
      FROM pg_proc WHERE oid = to_regprocedure('public.current_property_id()')`);
  if (scope.length !== 1 || scope[0].source !== CURRENT_PROPERTY_SOURCE || scope[0].provolatile !== 's') {
    problems.push('current_property_id() differs from the tested version');
  }
  return problems;
}
