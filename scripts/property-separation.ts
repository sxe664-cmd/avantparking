import type { ClientBase } from 'pg';

// The database design that keeps each property's rows apart. tests/db/property-scoping.test.ts holds the
// running database to it after migrations, and the migration rehearsal holds production to it, so both
// check one rule. Every problem names a table, function or role, never a stored value.
export const APP_ROLE = 'parking_app';
// Infrastructure tables written by the server itself, never through parking_app.
export const UNSCOPED_TABLES: Record<string, string> = {
  incident_alert_limits: 'alert repeat limits, keyed by property_id explicitly',
  parking_schema_migrations: 'migration ledger, written only by the setup script',
  signup_policy: 'allowed staff email domain, read only by Supabase Auth',
};
// Functions Supabase Auth calls itself; the app role never runs them.
const AUTH_HOOKS = ['hook_staff_signup'];
// The body of current_property_id() from 0018. A change to it must change this line too.
const CURRENT_PROPERTY_SOURCE = `DECLARE property integer := nullif(current_setting('app.property_id', true), '')::integer; BEGIN IF property IS NULL THEN RAISE EXCEPTION 'No property is set for this database request.' USING ERRCODE = '42501'; END IF; RETURN property; END`;
const exactPolicy = (column: string) =>
  `* (${column} = ( SELECT current_property_id() AS current_property_id)) (${column} = ( SELECT current_property_id() AS current_property_id))`;

export async function separationProblems(client: ClientBase): Promise<string[]> {
  const rows = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;
  const problems: string[] = [];

  const role = await rows(`SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname='${APP_ROLE}'`);
  if (JSON.stringify(role) !== JSON.stringify([{ rolsuper: false, rolbypassrls: false, rolcanlogin: false }])) {
    problems.push(`${APP_ROLE} can bypass row level security or log in`);
  }

  for (const t of await rows(`SELECT c.relname, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default
      FROM pg_class c LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='property_id' AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND c.relname<>'properties'
        AND has_table_privilege('${APP_ROLE}', c.oid, 'SELECT,INSERT,UPDATE,DELETE') ORDER BY 1`)) {
    if (!(t.relname in UNSCOPED_TABLES) && !(t.attnotnull && t.default === 'current_property_id()')) {
      problems.push(`${t.relname} does not take property_id from the request`);
    }
  }

  // Everything the app role can reach, in any schema and of any kind: a view or other relation runs with its
  // owner's rights and skips row level security, so only property tables with the exact policy may be reachable.
  // Objects an extension owns, such as Supabase's pg_net and pg_cron, hold no property data. Supabase grants some
  // of them to every role, so they are left out here; docs/testing/TESTS.md records that gap.
  const extensionMember = (catalog: string, oid: string) =>
    `EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='${catalog}'::regclass AND d.objid=${oid} AND d.deptype='e')`;  const reach = `(has_any_column_privilege('${APP_ROLE}', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
    OR has_table_privilege('${APP_ROLE}', c.oid, 'DELETE,TRUNCATE,TRIGGER'))`;
  for (const t of await rows(`SELECT n.nspname, c.relname, c.relkind, c.relrowsecurity,
        (has_table_privilege('${APP_ROLE}', c.oid, 'TRUNCATE,TRIGGER,REFERENCES')
          OR has_any_column_privilege('${APP_ROLE}', c.oid, 'REFERENCES')) AS bypass_privilege,
        array_agg(p.polcmd::text || ' ' || pg_get_expr(p.polqual, p.polrelid) || ' ' || pg_get_expr(p.polwithcheck, p.polrelid))
          FILTER (WHERE p.oid IS NOT NULL) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_policy p ON p.polrelid=c.oid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${reach}
        AND has_schema_privilege('${APP_ROLE}', n.oid, 'USAGE') AND NOT ${extensionMember('pg_class', 'c.oid')}
      GROUP BY c.oid, 1, 2, 3, 4, 5 ORDER BY 1, 2`)) {
    if (t.nspname !== 'public' || t.relkind !== 'r' || t.relname in UNSCOPED_TABLES) {
      problems.push(`${APP_ROLE} can reach ${t.nspname}.${t.relname}, which is not a property table`);
      continue;
    }
    const expected = [exactPolicy(t.relname === 'properties' ? 'id' : 'property_id')];
    if (!t.relrowsecurity || JSON.stringify(t.policies) !== JSON.stringify(expected)) {
      problems.push(`${t.relname} does not have exactly the property policy with row level security on`);
    }
    // TRUNCATE, TRIGGER and REFERENCES act on the whole table and ignore row level security.
    if (t.bypass_privilege) problems.push(`${APP_ROLE} holds TRUNCATE, TRIGGER or REFERENCES on ${t.relname}`);  }
  for (const schema of await rows(`SELECT nspname FROM pg_namespace WHERE has_schema_privilege('${APP_ROLE}', oid, 'USAGE')
      AND nspname NOT IN ('public', 'pg_catalog', 'information_schema') AND nspname !~ '^pg_(toast_)?temp_'
      AND NOT ${extensionMember('pg_namespace', 'pg_namespace.oid')} ORDER BY 1`)) {
    problems.push(`${APP_ROLE} can use schema ${schema.nspname}`);
  }
  for (const schema of await rows(`SELECT nspname FROM pg_namespace WHERE has_schema_privilege('${APP_ROLE}', oid, 'CREATE')
      AND nspname !~ '^pg_(toast_)?temp_' ORDER BY 1`)) {
    problems.push(`${APP_ROLE} can create objects in schema ${schema.nspname}`);
  }  for (const link of await rows(`SELECT c.conname FROM pg_constraint c
      WHERE c.contype='f' AND c.connamespace='public'::regnamespace AND c.confrelid<>'public.properties'::regclass
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id')
        AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='property_id' AND a.attnum=ANY(c.conkey))
      ORDER BY 1`)) problems.push(`link ${link.conname} does not include property_id`);

  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef AND NOT ${extensionMember('pg_proc', 'pg_proc.oid')} ORDER BY 1`)) {
    problems.push(`${fn.proname} runs with its owner's rights`);
  }
  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosrc ~* '\\mid\\s*=\\s*1\\M' AND NOT ${extensionMember('pg_proc', 'pg_proc.oid')} ORDER BY 1`)) {
    problems.push(`${fn.proname} reads a fixed row by id 1`);
  }
  for (const fn of await rows(`SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND NOT has_function_privilege('${APP_ROLE}', oid, 'EXECUTE') AND NOT ${extensionMember('pg_proc', 'pg_proc.oid')}
      AND proname <> ALL($1) ORDER BY 1`, [AUTH_HOOKS])) {
    problems.push(`${APP_ROLE} cannot run ${fn.proname}`);
  }
  const scope = await rows(`SELECT trim(regexp_replace(prosrc, '\\s+', ' ', 'g')) AS source, provolatile
      FROM pg_proc WHERE oid = to_regprocedure('public.current_property_id()')`);
  if (scope.length !== 1 || scope[0].source !== CURRENT_PROPERTY_SOURCE || scope[0].provolatile !== 's') {
    problems.push('current_property_id() differs from the tested version');
  }
  return problems;
}
