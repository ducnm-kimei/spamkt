// S0-03 RLS safety net (CLAUDE.md invariants 1 and 3). One pure validator over a catalog snapshot:
// the live test feeds it what spa_app reads from pg_catalog of the Compose database; the negative
// tests feed it synthetic rows for each failure mode. So a relation, grant, role membership or
// function added later without its protections turns this suite red, without any test creating
// real objects (no DDL, no migrator or superuser credentials).
//
// Policies are checked structurally: a permissive policy that applies to spa_app may only use the
// tenant predicate `tenant_id = current_setting('app.tenant_id')::uuid` (see TENANT_SHAPE), and
// every command spa_app holds a privilege for must be covered by one. Per-table behaviour (rows of
// tenant B invisible from tenant A) is covered by test/isolation.
import { describe, expect, it } from 'vitest';
import { onFreshConnection } from '../support/db.js';

type Names = Readonly<Record<string, string>>;

/**
 * Tables WITH a tenant_id column that are exempt from the tenant RLS rules (ENABLE, FORCE, policy):
 * exact `schema.table` → reason. Never exempts ownership, privilege, role or view rules. An
 * exempt table must grant NOTHING to any role but its owner (spa_app, spa_relay, PUBLIC or any other
 * grantee, table or column level; #104): with no RLS any privilege would read or write every
 * tenant's rows, so access is through a reviewed DEFINER_FUNCTIONS entry only
 * (exempt-table-privilege).
 */
const RLS_EXEMPT: Names = {
  // S0-09a, owner decision 22/10 (option a), CLAUDE.md invariant 1. spa_app holds no privilege on
  // it (so it is not in GLOBAL_TABLES either): its only access is public.lookup_tenant(text).
  'public.tenant_domains':
    'Global Host → tenant routing (hostname → tenant_id only), read before any tenant context exists',
};

/**
 * Relations WITHOUT a tenant_id column that spa_app may access at all (any table or column
 * privilege): exact `schema.table` → reason. A business table that forgot tenant_id is not listed
 * here, so it fails. Empty today: every relation spa_app can access has a tenant_id column.
 * drizzle.__drizzle_migrations is migrator bookkeeping that spa_app cannot access (no grant, no
 * schema USAGE), so it needs no entry; granting it would fail.
 */
const GLOBAL_TABLES: Names = {};

/**
 * SECURITY DEFINER functions in non-system schemas that spa_app may EXECUTE, or that a trigger
 * fires on a relation spa_app can write (INSERT/UPDATE/DELETE, table or column grant; a trigger
 * needs no EXECUTE from the writer): exact `schema.name(type, type)` → reason, argument TYPES only,
 * no argument names, identifiers quoted only when needed (SIGNATURE_SQL), for example
 * 'public.lookup_tenant(text)'. They run with their owner's rights, so each one is a possible way
 * around RLS and must be reviewed. A listed function owned by a superuser or BYPASSRLS role still
 * fails.
 */
const DEFINER_FUNCTIONS: Names = {
  // S0-09a (migration 0007): owner spa_migrator, search_path pg_catalog, static exact equality on
  // the canonical hostname, returns only the tenant UUID or NULL; hardening asserted in
  // test/db/tenant-domains.test.sql and test/db/tenant-resolution.test.ts.
  'public.lookup_tenant(text)':
    'Host → tenant UUID routing over tenant_domains only; reads no tenant business table',
};

interface Lists {
  exempt: Names;
  globals: Names;
  definers: Names;
}
const SHIPPED: Lists = { exempt: RLS_EXEMPT, globals: GLOBAL_TABLES, definers: DEFINER_FUNCTIONS };

const APP_ROLE = 'spa_app';
const RELAY_ROLE = 'spa_relay';
const ALL_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
];
const FORBIDDEN_PRIVILEGES = new Set(['TRUNCATE', 'REFERENCES', 'TRIGGER']);
const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
type Command = (typeof COMMANDS)[number];

interface RoleRow {
  name: string;
  superuser: boolean;
  bypassRls: boolean;
  createDb: boolean;
  createRole: boolean;
  replication: boolean;
}

interface PolicyRow {
  name: string;
  /** pg_policy.polcmd: '*' (ALL), 'r' (SELECT), 'a' (INSERT), 'w' (UPDATE), 'd' (DELETE). */
  cmd: '*' | 'r' | 'a' | 'w' | 'd';
  permissive: boolean;
  /** Policy roles include PUBLIC or a role whose privileges spa_app has. */
  appliesToApp: boolean;
  using: string | null;
  check: string | null;
}

interface RelationRow {
  schema: string;
  name: string;
  /** pg_class.relkind: r table (incl. partitions), p partitioned, f foreign, v view, m matview. */
  kind: 'r' | 'p' | 'f' | 'v' | 'm';
  hasTenantId: boolean;
  rls: boolean;
  force: boolean;
  /** Views only: reloptions has security_invoker set to true. */
  securityInvoker: boolean;
  policies: PolicyRow[];
  /**
   * Effective privileges of spa_app (directly, through PUBLIC or membership), on the table or on
   * any of its columns (SELECT, INSERT, UPDATE, REFERENCES can be granted per column).
   */
  appPrivileges: string[];
  /** Effective privileges of spa_relay, table or column level, like appPrivileges. */
  relayPrivileges: string[];
  /** Privileges granted to PUBLIC itself (ACL grantee 0), on the table or on any column. */
  publicPrivileges: string[];
  /**
   * `role-PRIVILEGE` of every other ACL grantee (table or column level): not the owner, PUBLIC,
   * spa_app or spa_relay (those three are the fields above).
   */
  otherGrants: string[];
}

interface DefinerRow {
  /** `schema.name(type, type)`, see SIGNATURE_SQL. */
  signature: string;
  /** The owner is a superuser or has BYPASSRLS. */
  ownerElevated: boolean;
  /** spa_app has EXECUTE on it. */
  executable: boolean;
  /** Relations spa_app can write (INSERT/UPDATE/DELETE) that have a trigger calling it. */
  triggerOn: string[];
}

interface CatalogSnapshot {
  currentUser: string;
  role: RoleRow | null;
  /** Every role spa_app is a member of (pg_auth_members, recursively, any INHERIT/SET option). */
  memberOf: RoleRow[];
  /** CREATE / TEMPORARY that spa_app holds on the current database. */
  databasePrivileges: string[];
  /** Non-system relations of kinds r, p, f, v, m, with or without tenant_id or privileges. */
  relations: RelationRow[];
  /** Every SECURITY DEFINER function in non-system schemas, with how spa_app reaches it. */
  definerFunctions: DefinerRow[];
  /** Every object spa_app owns (pg_shdepend), in any schema, including system ones. */
  appOwned: string[];
  /** Objects, in any schema, owned by another role spa_app is a member of. */
  ownedByAppRoles: string[];
  /** Schemas where spa_app has CREATE. */
  appCreateSchemas: string[];
}

// The tenant predicate as pg_get_expr deparses it, tolerant only of cosmetic differences: parens,
// an optional pg_catalog. qualifier, an optional ::text on the literal, operand order. Anything
// else fails: `... OR true`, `IS NOT NULL`, another setting or column, evil.current_setting, and
// the missing_ok form (it returns NULL, an empty result instead of an error, which invariant 1
// forbids). The live test also accepts the exact deparse of public.tenants.tenant_isolation after
// checking that one against this shape, so a cosmetic deparse change in a PostgreSQL upgrade fails
// a single, clear assertion instead of every table.
const SETTING = String.raw`\(*(?:pg_catalog\.)?current_setting\('app\.tenant_id'(?:::text)?\)\)*::uuid`;
const TENANT_SHAPE = new RegExp(
  String.raw`^\(*(?:tenant_id = ${SETTING}|${SETTING} = tenant_id)\)*$`,
);
const normalize = (expr: string) => expr.replace(/\s+/g, ' ').trim();
const matchesShape = (expr: string | null) => expr !== null && TENANT_SHAPE.test(normalize(expr));

const POLICY_COMMANDS: Record<PolicyRow['cmd'], readonly Command[]> = {
  '*': COMMANDS,
  r: ['SELECT'],
  a: ['INSERT'],
  w: ['UPDATE'],
  d: ['DELETE'],
};

function mapProblems(name: string, map: Names, key: RegExp): string[] {
  return Object.entries(map)
    .filter(([entry, reason]) => !key.test(entry) || reason.trim() === '')
    .map(([entry]) => `bad-${name}: ${entry}`);
}
const RELATION_KEY = /^[^.\s]+\.[^.\s]+$/;
const FUNCTION_KEY = /^[^.\s]+\.[^.\s(]+\(.*\)$/;
const listProblems = (lists: Lists) => [
  ...mapProblems('exemption', lists.exempt, RELATION_KEY),
  ...mapProblems('global-table', lists.globals, RELATION_KEY),
  ...mapProblems('definer-function', lists.definers, FUNCTION_KEY),
];

function roleProblems(role: RoleRow): string[] {
  const flags = [
    ['superuser', role.superuser],
    ['bypassrls', role.bypassRls],
    ['createdb', role.createDb],
    ['createrole', role.createRole],
    ['replication', role.replication],
  ] as const;
  return flags.filter(([, on]) => on).map(([flag]) => `role-${flag}: ${role.name}`);
}

const VIEW_KINDS = new Set(['v', 'm']);

/**
 * Every safety violation in the snapshot as `category: subject`; empty means safe. `accepted` are
 * exact predicate strings accepted besides TENANT_SHAPE (the live reference deparse).
 */
function validateCatalog(
  snapshot: CatalogSnapshot,
  partial: Partial<Lists> = {},
  accepted: ReadonlySet<string> = new Set(),
): string[] {
  const lists: Lists = { exempt: {}, globals: {}, definers: {}, ...partial };
  const { exempt, globals, definers } = lists;
  const isTenant = (e: string | null) => e !== null && (accepted.has(e) || matchesShape(e));
  const out = listProblems(lists);

  const { role } = snapshot;
  if (!role) out.push(`role-missing: ${APP_ROLE}`);
  else {
    if (snapshot.currentUser !== role.name)
      out.push(`not-connected-as-app: ${snapshot.currentUser}`);
    out.push(...roleProblems(role));
  }
  // Any membership is refused, like 010-roles.sh: even NOINHERIT / SET-only grants other rights.
  for (const member of snapshot.memberOf) {
    out.push(`role-membership: ${member.name}`);
    if (member.name.startsWith('pg_')) out.push(`role-member-of-predefined: ${member.name}`);
    out.push(...roleProblems(member));
  }
  out.push(...snapshot.databasePrivileges.map((p) => `app-database-privilege-${p}: current`));
  out.push(...snapshot.appOwned.map((object) => `app-owns: ${object}`));
  out.push(...snapshot.ownedByAppRoles.map((object) => `app-member-of-owner: ${object}`));
  out.push(...snapshot.appCreateSchemas.map((schema) => `app-create-schema: ${schema}`));

  // Reachable: callable by spa_app, or fired by a trigger on one of spa_app's writes.
  const reachable = snapshot.definerFunctions.filter((f) => f.executable || f.triggerOn.length > 0);
  const signatures = new Set(reachable.map((f) => f.signature));
  for (const f of reachable) {
    if (!Object.hasOwn(definers, f.signature))
      out.push(`unlisted-security-definer: ${f.signature}`);
    if (f.ownerElevated) out.push(`security-definer-elevated-owner: ${f.signature}`);
  }
  for (const key of Object.keys(definers)) {
    if (!signatures.has(key)) out.push(`stale-definer-function: ${key}`);
  }

  const ids = new Map(snapshot.relations.map((r) => [`${r.schema}.${r.name}`, r]));
  for (const key of Object.keys(exempt)) {
    const r = ids.get(key);
    if (!r?.hasTenantId || VIEW_KINDS.has(r.kind)) out.push(`stale-exemption: ${key}`);
  }
  for (const key of Object.keys(globals)) {
    if (ids.get(key)?.hasTenantId !== false) out.push(`stale-global-table: ${key}`);
  }

  for (const [id, r] of ids) {
    const access = r.appPrivileges.length > 0;
    for (const p of r.appPrivileges.filter((p) => FORBIDDEN_PRIVILEGES.has(p))) {
      out.push(`app-privilege-${p}: ${id}`);
    }
    if (access && !r.hasTenantId && !Object.hasOwn(globals, id)) out.push(`unlisted-global: ${id}`);
    // A view runs with its owner's rights unless security_invoker: the owner (table owner) is not
    // subject to non-FORCE RLS, and a matview is a copy that has no RLS at all.
    if (access && r.kind === 'v' && !r.securityInvoker)
      out.push(`view-not-security-invoker: ${id}`);
    if (access && r.kind === 'm' && r.hasTenantId) out.push(`matview-with-tenant-data: ${id}`);
    if (r.hasTenantId && Object.hasOwn(exempt, id)) {
      const holders = [
        [APP_ROLE, r.appPrivileges],
        [RELAY_ROLE, r.relayPrivileges],
        ['PUBLIC', r.publicPrivileges],
      ] as const;
      for (const [who, privileges] of holders) {
        for (const p of privileges) out.push(`exempt-table-privilege-${who}-${p}: ${id}`);
      }
      for (const grant of r.otherGrants) out.push(`exempt-table-privilege-${grant}: ${id}`);
    }
    if (!r.hasTenantId || VIEW_KINDS.has(r.kind) || Object.hasOwn(exempt, id)) continue;

    if (!r.rls) out.push(`rls-disabled: ${id}`);
    if (!r.force) out.push(`rls-not-forced: ${id}`);
    // Permissive policies are OR-ed: one with any expression other than the tenant predicate
    // opens the table. A NULL expression grants nothing (PostgreSQL treats a missing USING of a
    // SELECT/DELETE policy and a missing WITH CHECK of an INSERT policy as deny), except that a
    // missing WITH CHECK of an ALL or UPDATE policy falls back to its USING.
    const permissive = r.policies.filter((p) => p.appliesToApp && p.permissive);
    for (const p of permissive) {
      if ([p.using, p.check].some((e) => e !== null && !isTenant(e))) {
        out.push(`non-tenant-permissive-policy: ${id}.${p.name}`);
      }
    }
    if (permissive.length === 0) {
      out.push(`no-policy: ${id}`);
      continue;
    }
    const covers = (p: PolicyRow, command: Command): boolean => {
      const check = p.check ?? (p.cmd === '*' || p.cmd === 'w' ? p.using : null);
      return (
        POLICY_COMMANDS[p.cmd].includes(command) &&
        (command === 'INSERT' || isTenant(p.using)) &&
        (command === 'SELECT' || command === 'DELETE' || isTenant(check))
      );
    };
    // Commands spa_app has no privilege for are denied before RLS and need no policy.
    for (const command of COMMANDS) {
      if (r.appPrivileges.includes(command) && !permissive.some((p) => covers(p, command))) {
        out.push(`no-tenant-policy-${command}: ${id}`);
      }
    }
  }
  return out;
}

// Reserved PostgreSQL namespaces: catalogs, information_schema, pg_toast, pg_temp_N, ...
const NON_SYSTEM = `n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'`;
const ROLE_COLUMNS = `r.rolname AS name, r.rolsuper AS superuser, r.rolbypassrls AS "bypassRls",
  r.rolcreatedb AS "createDb", r.rolcreaterole AS "createRole", r.rolreplication AS replication`;
const APP = `app AS (SELECT oid FROM pg_roles WHERE rolname = $1)`;
// Effective table- or column-level privileges of role oid `who` on pg_class c, from $2.
const PRIVILEGES_OF = (who: string) => `ARRAY(SELECT p FROM unnest($2::text[]) AS p
  WHERE has_table_privilege(${who}, c.oid, p)
     OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
         AND has_any_column_privilege(${who}, c.oid, p)))`;
// The DEFINER_FUNCTIONS key of pg_proc p in pg_namespace n: argument types only (not
// pg_get_function_identity_arguments, which includes argument names).
const SIGNATURE_SQL = `format('%I.%I(%s)', n.nspname, p.proname, oidvectortypes(p.proargtypes))`;

async function readCatalog(): Promise<CatalogSnapshot> {
  return onFreshConnection(async (query) => {
    const [who] = await query('SELECT current_user AS name');
    const [role] = await query(`SELECT ${ROLE_COLUMNS} FROM pg_roles r WHERE r.rolname = $1`, [
      APP_ROLE,
    ]);
    // Every pg_auth_members row, whatever its INHERIT / SET options, like 010-roles.sh.
    const memberOf = await query(
      `WITH RECURSIVE ${APP}, m(oid) AS (
         SELECT a.roleid FROM pg_auth_members a, app WHERE a.member = app.oid
         UNION SELECT a.roleid FROM pg_auth_members a JOIN m ON a.member = m.oid)
       SELECT ${ROLE_COLUMNS} FROM pg_roles r JOIN m ON r.oid = m.oid ORDER BY 1`,
      [APP_ROLE],
    );
    const [db] = await query(
      `WITH ${APP} SELECT ARRAY(SELECT p FROM unnest('{CREATE,TEMPORARY}'::text[]) AS p
         WHERE has_database_privilege(app.oid, current_database(), p)) AS privileges FROM app`,
      [APP_ROLE],
    );
    // pg_class directly (not information_schema, which hides relations without privileges), every
    // non-system schema; partitions are kind r.
    const relations = await query(
      `WITH ${APP}
       SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relrowsecurity AS rls,
              c.relforcerowsecurity AS force,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                        AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped)
                AS "hasTenantId",
              EXISTS (SELECT 1 FROM unnest(c.reloptions) AS o
                       WHERE o ~* '^security_invoker=(t|tr|tru|true|y|ye|yes|on|1)$')
                AS "securityInvoker",
              ${PRIVILEGES_OF('app.oid')} AS "appPrivileges",
              coalesce(${PRIVILEGES_OF('relay.oid')}, '{}') AS "relayPrivileges",
              ARRAY(SELECT DISTINCT a.privilege_type FROM (
                      SELECT (aclexplode(c.relacl)).*
                      UNION ALL SELECT (aclexplode(att.attacl)).* FROM pg_attribute att
                       WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL) a
                     WHERE a.grantee = 0 ORDER BY 1) AS "publicPrivileges",
              ARRAY(SELECT DISTINCT pg_get_userbyid(a.grantee) || '-' || a.privilege_type FROM (
                      SELECT (aclexplode(c.relacl)).*
                      UNION ALL SELECT (aclexplode(att.attacl)).* FROM pg_attribute att
                       WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL) a
                     WHERE a.grantee NOT IN (0, c.relowner, app.oid)
                       AND a.grantee IS DISTINCT FROM relay.oid ORDER BY 1) AS "otherGrants",
              coalesce((SELECT json_agg(json_build_object(
                          'name', pol.polname,
                          'cmd', pol.polcmd,
                          'permissive', pol.polpermissive,
                          'appliesToApp', '{0}'::oid[] && pol.polroles OR EXISTS (
                             SELECT 1 FROM unnest(pol.polroles) AS pr(oid)
                              WHERE pr.oid <> 0 AND pg_has_role(app.oid, pr.oid, 'USAGE')),
                          'using', pg_get_expr(pol.polqual, pol.polrelid),
                          'check', pg_get_expr(pol.polwithcheck, pol.polrelid)) ORDER BY pol.polname)
                          FROM pg_policy pol WHERE pol.polrelid = c.oid), '[]') AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, app
         LEFT JOIN pg_roles relay ON relay.rolname = $3
        WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND ${NON_SYSTEM}
        ORDER BY 1, 2`,
      [APP_ROLE, ALL_PRIVILEGES, RELAY_ROLE],
    );
    // Every definer function, EXECUTE or not: a trigger fires it on spa_app's writes regardless.
    const definerFunctions = await query(
      `WITH ${APP}
       SELECT ${SIGNATURE_SQL} AS signature,
              (o.rolsuper OR o.rolbypassrls) AS "ownerElevated",
              has_function_privilege(app.oid, p.oid, 'EXECUTE') AS executable,
              ARRAY(SELECT DISTINCT t.tgrelid::regclass::text FROM pg_trigger t
                     WHERE t.tgfoid = p.oid AND EXISTS (
                       SELECT 1 FROM unnest('{INSERT,UPDATE,DELETE}'::text[]) AS w
                        WHERE has_table_privilege(app.oid, t.tgrelid, w)
                           OR (w <> 'DELETE' AND has_any_column_privilege(app.oid, t.tgrelid, w)))
                     ORDER BY 1) AS "triggerOn"
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_roles o ON o.oid = p.proowner, app
        WHERE p.prosecdef AND ${NON_SYSTEM}
        ORDER BY 1`,
      [APP_ROLE],
    );
    const owned = await query(
      `WITH ${APP} SELECT pg_describe_object(d.classid, d.objid, d.objsubid) AS object
         FROM pg_shdepend d, app
        WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = app.oid AND d.deptype = 'o'
          AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
        ORDER BY 1`,
      [APP_ROLE],
    );
    // Membership in an owner role gives its rights (DDL, ALTER ... DISABLE RLS) without owning.
    const ownedByAppRoles = await query(
      `WITH ${APP}, objects(object, owner) AS (
         SELECT 'relation ' || c.oid::regclass::text, c.relowner FROM pg_class c
         UNION ALL SELECT 'schema ' || n.nspname, n.nspowner FROM pg_namespace n
         UNION ALL SELECT 'function ' || p.oid::regprocedure::text, p.proowner FROM pg_proc p)
       SELECT o.object || ' (owner ' || pg_get_userbyid(o.owner) || ')' AS object FROM objects o, app
        WHERE o.owner <> app.oid AND pg_has_role(app.oid, o.owner, 'MEMBER') ORDER BY 1`,
      [APP_ROLE],
    );
    const create = await query(
      `WITH ${APP} SELECT n.nspname AS schema FROM pg_namespace n, app
        WHERE has_schema_privilege(app.oid, n.oid, 'CREATE') ORDER BY 1`,
      [APP_ROLE],
    );
    return {
      currentUser: String(who!.name),
      role: (role as RoleRow | undefined) ?? null,
      memberOf: memberOf as unknown as RoleRow[],
      databasePrivileges: (db?.privileges as string[] | undefined) ?? [],
      relations: relations as unknown as RelationRow[],
      definerFunctions: definerFunctions as unknown as DefinerRow[],
      appOwned: owned.map((row) => String(row.object)),
      ownedByAppRoles: ownedByAppRoles.map((row) => String(row.object)),
      appCreateSchemas: create.map((row) => String(row.schema)),
    };
  });
}

describe('RLS safety net: live catalog', () => {
  it('spa_app is safe and every relation in every schema is protected', async () => {
    const snapshot = await readCatalog();
    // Guard against an empty or wrongly filtered scan passing silently.
    const byId = new Map(snapshot.relations.map((r) => [`${r.schema}.${r.name}`, r]));
    expect(byId.get('public.tenants')).toMatchObject({ hasTenantId: true, rls: true, force: true });
    expect(byId.get('public.branches')).toMatchObject({
      hasTenantId: true,
      rls: true,
      force: true,
    });
    // Seen although spa_app has no grant or schema USAGE there: the scan is not limited by
    // privileges or schema (if spa_app ever gets access, the validator reports unlisted-global).
    expect(byId.get('drizzle.__drizzle_migrations')).toMatchObject({ hasTenantId: false });
    expect(snapshot.currentUser).toBe(APP_ROLE);
    // The one RLS exemption (S0-09a): no RLS, and no privilege at all for spa_app; reached only
    // through the listed definer function, owned by an ordinary role and executable by spa_app.
    expect(byId.get('public.tenant_domains')).toMatchObject({
      hasTenantId: true,
      rls: false,
      appPrivileges: [],
      relayPrivileges: [],
      publicPrivileges: [],
      otherGrants: [],
    });
    // The scan does see spa_relay's privileges (it exists in every stack: S0-08).
    expect(byId.get('public.outbox_events')?.relayPrivileges).toContain('SELECT');
    expect(snapshot.definerFunctions).toContainEqual({
      signature: 'public.lookup_tenant(text)',
      ownerElevated: false,
      executable: true,
      triggerOn: [],
    });

    // The reference policy: if a PostgreSQL upgrade deparses it differently, only this fails;
    // update TENANT_SHAPE after checking the new form.
    const reference = byId
      .get('public.tenants')
      ?.policies.find((p) => p.name === 'tenant_isolation');
    expect(reference?.using, 'deparsed tenant_isolation USING').toMatch(TENANT_SHAPE);
    expect(reference?.check, 'deparsed tenant_isolation WITH CHECK').toMatch(TENANT_SHAPE);
    const accepted = new Set([reference!.using!, reference!.check!]);

    expect(validateCatalog(snapshot, SHIPPED, accepted)).toEqual([]);
  });
});

describe('RLS safety net: DEFINER_FUNCTIONS key form', () => {
  it('a function with named arguments yields `schema.name(type, type)`, as documented', async () => {
    // A built-in with argument names stands in for public.lookup_tenant(host text): the scan
    // needs no DDL. Its key carries the types only, like 'public.lookup_tenant(text)'.
    const [row] = await onFreshConnection((query) =>
      query(
        `SELECT ${SIGNATURE_SQL} AS signature,
                pg_get_function_identity_arguments(p.oid) AS "identityArgs"
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.oid = 'pg_catalog.make_date(integer, integer, integer)'::regprocedure`,
      ),
    );
    expect(row?.identityArgs).toBe('year integer, month integer, day integer');
    expect(row?.signature).toBe('pg_catalog.make_date(integer, integer, integer)');
    expect(String(row?.signature)).toMatch(FUNCTION_KEY);
    expect('public.lookup_tenant(text)').toMatch(FUNCTION_KEY);
  });
});

// ---- Synthetic catalog rows: the same validator, every failure mode ----

const TENANT_EXPR = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";
const CRUD = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const ROLE: RoleRow = {
  name: APP_ROLE,
  superuser: false,
  bypassRls: false,
  createDb: false,
  createRole: false,
  replication: false,
};
const ROLE_FLAGS = ['superuser', 'bypassRls', 'createDb', 'createRole', 'replication'] as const;
const tenantPolicy = (over: Partial<PolicyRow> = {}): PolicyRow => ({
  name: 'tenant_isolation',
  cmd: '*',
  permissive: true,
  appliesToApp: true,
  using: TENANT_EXPR,
  check: TENANT_EXPR,
  ...over,
});
const relation = (over: Partial<RelationRow> = {}): RelationRow => ({
  schema: 'public',
  name: 'tenants',
  kind: 'r',
  hasTenantId: true,
  rls: true,
  force: true,
  securityInvoker: false,
  policies: [tenantPolicy()],
  appPrivileges: CRUD,
  relayPrivileges: [],
  publicPrivileges: [],
  otherGrants: [],
  ...over,
});
const safeSnapshot = (extra: RelationRow[] = []): CatalogSnapshot => ({
  currentUser: APP_ROLE,
  role: ROLE,
  memberOf: [],
  databasePrivileges: [],
  relations: [relation(), relation({ name: 'branches' }), ...extra],
  definerFunctions: [],
  appOwned: [],
  ownedByAppRoles: [],
  appCreateSchemas: [],
});
// A new relation in a non-public schema, so a public-only scan could not have caught it.
const newRel = (over: Partial<RelationRow> = {}) =>
  relation({ schema: 'crm', name: 'customers', ...over });
const globalRel = (over: Partial<RelationRow> = {}) =>
  newRel({ hasTenantId: false, rls: false, force: false, policies: [], ...over });
const policies = (...list: PolicyRow[]) => newRel({ policies: list });
const missing = (...commands: string[]) =>
  commands.map((c) => `no-tenant-policy-${c}: crm.customers`);
const ALL_MISSING = missing('SELECT', 'INSERT', 'UPDATE', 'DELETE');
const nonTenant = (name = 'tenant_isolation') =>
  `non-tenant-permissive-policy: crm.customers.${name}`;
const selectPolicy = tenantPolicy({ name: 's', cmd: 'r', check: null });
const insertPolicy = tenantPolicy({ name: 'i', cmd: 'a', using: null });

interface RelationCase {
  name: string;
  row: RelationRow;
  expected?: string[];
  globals?: Names;
}
interface ListCase {
  name: string;
  lists: Partial<Lists>;
  rows?: RelationRow[];
  definerFunctions?: DefinerRow[];
  expected: string[];
}

describe('RLS safety net: validator', () => {
  it.each<RelationCase>([
    { name: 'no RLS', row: newRel({ rls: false }), expected: ['rls-disabled: crm.customers'] },
    {
      name: 'no FORCE',
      row: newRel({ force: false }),
      expected: ['rls-not-forced: crm.customers'],
    },
    {
      name: 'plain CREATE TABLE, even without any grant',
      row: newRel({ rls: false, force: false, policies: [], appPrivileges: [] }),
      expected: [
        'rls-disabled: crm.customers',
        'rls-not-forced: crm.customers',
        'no-policy: crm.customers',
      ],
    },
    { name: 'no policy', row: policies(), expected: ['no-policy: crm.customers'] },
    {
      name: 'only a restrictive tenant policy',
      row: policies(tenantPolicy({ permissive: false })),
      expected: ['no-policy: crm.customers'],
    },
    {
      name: 'tenant policy restricted to roles spa_app is not in',
      row: policies(tenantPolicy({ appliesToApp: false })),
      expected: ['no-policy: crm.customers'],
    },
    {
      name: 'SELECT and INSERT policies only, with UPDATE and DELETE granted',
      row: policies(selectPolicy, insertPolicy),
      expected: missing('UPDATE', 'DELETE'),
    },
    {
      name: 'INSERT policy without WITH CHECK (denies, does not cover)',
      row: newRel({
        policies: [selectPolicy, tenantPolicy({ name: 'i', cmd: 'a', using: null, check: null })],
        appPrivileges: ['SELECT', 'INSERT'],
      }),
      expected: missing('INSERT'),
    },
    {
      name: 'per-command policies without DELETE',
      row: policies(selectPolicy, insertPolicy, tenantPolicy({ name: 'u', cmd: 'w' })),
      expected: missing('DELETE'),
    },
    ...[
      "((tenant_id = (current_setting('app.tenant_id'::text))::uuid) OR true)",
      "(current_setting('app.tenant_id'::text) IS NOT NULL)",
      "(tenant_id = (evil.current_setting('app.tenant_id'::text))::uuid)",
      "(tenant_id = (current_setting('app.tenant_id'::text, true))::uuid)",
      "(tenant_id = (current_setting('app.branch_id'::text))::uuid)",
      "(tenant_id = (current_setting('app.tenant_id_x'::text))::uuid)",
      "(branch_id = (current_setting('app.tenant_id'::text))::uuid)",
      "(tenant_id = (current_setting('app.tenant_id'::text))::uuid) OR (true)",
      'true',
    ].map((expr) => ({
      name: `non-tenant predicate: ${expr}`,
      row: policies(tenantPolicy({ using: expr, check: expr })),
      expected: [nonTenant(), ...ALL_MISSING],
    })),
    {
      name: 'extra permissive SELECT policy ignoring the tenant (OR-ed)',
      row: policies(
        tenantPolicy(),
        tenantPolicy({ name: 'open', cmd: 'r', using: 'true', check: null }),
      ),
      expected: [nonTenant('open')],
    },
    {
      name: 'canonical USING, WITH CHECK widened',
      row: policies(tenantPolicy({ check: 'true' })),
      expected: [nonTenant(), ...missing('INSERT', 'UPDATE')],
    },
    ...[...FORBIDDEN_PRIVILEGES].map((privilege) => ({
      name: `${privilege} (table or column) on a listed global table`,
      row: globalRel({ name: 'settings', appPrivileges: ['SELECT', privilege] }),
      expected: [`app-privilege-${privilege}: crm.settings`],
      globals: { 'crm.settings': 'global settings' },
    })),
    {
      name: 'business table without tenant_id that spa_app can read (table or column grant)',
      row: globalRel({ appPrivileges: ['SELECT'] }),
      expected: ['unlisted-global: crm.customers'],
    },
    {
      name: 'view without security_invoker',
      row: globalRel({ kind: 'v', name: 'v', appPrivileges: ['SELECT'] }),
      expected: ['view-not-security-invoker: crm.v'],
      globals: { 'crm.v': 'reporting view' },
    },
    {
      name: 'view with tenant_id without security_invoker',
      row: newRel({
        kind: 'v',
        name: 'v',
        rls: false,
        force: false,
        policies: [],
        appPrivileges: ['SELECT'],
      }),
      expected: ['view-not-security-invoker: crm.v'],
    },
    {
      name: 'matview with tenant_id spa_app can read',
      row: newRel({
        kind: 'm',
        name: 'mv',
        rls: false,
        force: false,
        policies: [],
        appPrivileges: ['SELECT'],
      }),
      expected: ['matview-with-tenant-data: crm.mv'],
    },
    {
      name: 'matview without tenant_id, not listed',
      row: globalRel({ kind: 'm', name: 'mv', appPrivileges: ['SELECT'] }),
      expected: ['unlisted-global: crm.mv'],
    },
  ])('fails: $name', ({ row, expected, globals = {} }) => {
    expect(validateCatalog(safeSnapshot([row]), { globals })).toEqual(expected);
  });

  it.each<RelationCase>([
    { name: 'valid tenant table in a non-public schema', row: newRel() },
    {
      name: 'ALL policy with USING only (WITH CHECK falls back)',
      row: policies(tenantPolicy({ check: null })),
    },
    {
      name: 'USING and WITH CHECK on two ALL policies',
      row: policies(
        tenantPolicy({ name: 'p_read', check: null }),
        tenantPolicy({ name: 'p_write', using: null }),
      ),
    },
    {
      name: 'append-only table: SELECT + INSERT granted, SELECT + INSERT policies',
      row: newRel({ policies: [selectPolicy, insertPolicy], appPrivileges: ['SELECT', 'INSERT'] }),
    },
    {
      name: 'tenant table spa_app has no privilege on, with a policy',
      row: newRel({ policies: [selectPolicy], appPrivileges: [] }),
    },
    { name: 'global table spa_app cannot access, unlisted', row: globalRel({ appPrivileges: [] }) },
    {
      name: 'listed global table',
      row: globalRel({ name: 'settings', appPrivileges: ['SELECT'] }),
      globals: { 'crm.settings': 'global settings' },
    },
    ...[
      "(tenant_id = (pg_catalog.current_setting('app.tenant_id'::text))::uuid)",
      "((current_setting('app.tenant_id'::text))::uuid = tenant_id)",
      "(tenant_id = (current_setting('app.tenant_id'))::uuid)",
      "tenant_id = current_setting('app.tenant_id')::uuid",
    ].map((expr) => ({
      name: `cosmetic form of the tenant predicate: ${expr}`,
      row: policies(tenantPolicy({ using: expr, check: expr })),
    })),
    {
      name: 'per-command policies covering every command',
      row: policies(
        selectPolicy,
        insertPolicy,
        tenantPolicy({ name: 'u', cmd: 'w' }),
        tenantPolicy({ name: 'd', cmd: 'd', check: null }),
      ),
    },
    {
      name: 'restrictive non-tenant policy next to the tenant policy (AND-ed)',
      row: policies(
        tenantPolicy(),
        tenantPolicy({ name: 'r', permissive: false, using: 'true', check: null }),
      ),
    },
    {
      name: 'policy for an unrelated role ignoring the tenant',
      row: policies(
        tenantPolicy(),
        tenantPolicy({ name: 'other', appliesToApp: false, using: 'true' }),
      ),
    },
    {
      name: 'security_invoker view over tenant tables',
      row: newRel({
        kind: 'v',
        name: 'v',
        rls: false,
        force: false,
        policies: [],
        securityInvoker: true,
      }),
    },
    {
      name: 'matview spa_app cannot access',
      row: newRel({ kind: 'm', name: 'mv', appPrivileges: [] }),
    },
  ])('passes: $name', ({ row, globals = {} }) => {
    expect(validateCatalog(safeSnapshot([row]), { globals })).toEqual([]);
  });

  it('accepts the exact live reference deparse, and only that, besides TENANT_SHAPE', () => {
    const upgraded = "(tenant_id = CAST(current_setting('app.tenant_id') AS uuid))";
    const row = policies(tenantPolicy({ using: upgraded, check: upgraded }));
    expect(validateCatalog(safeSnapshot([row]), {}, new Set([upgraded]))).toEqual([]);
    expect(validateCatalog(safeSnapshot([row]))).toEqual([nonTenant(), ...ALL_MISSING]);
  });

  describe('allowlists', () => {
    const domains = newRel({
      schema: 'public',
      name: 'tenant_domains',
      rls: false,
      force: false,
      policies: [],
      appPrivileges: [],
    });
    const exempt = { 'public.tenant_domains': 'global Host → tenant routing' };
    const fn = 'public.lookup_tenant(text)';
    const definer = (over: Partial<DefinerRow> = {}): DefinerRow => ({
      signature: fn,
      ownerElevated: false,
      executable: true,
      triggerOn: [],
      ...over,
    });
    const trigger = { executable: false, triggerOn: ['crm.notes'] };

    it('an exact, reasoned exemption skips only the RLS rules of that table', () => {
      expect(validateCatalog(safeSnapshot([domains]), { exempt })).toEqual([]);
      // The same name in another schema stays protected.
      const elsewhere = { ...domains, schema: 'crm' };
      expect(validateCatalog(safeSnapshot([domains, elsewhere]), { exempt })).toEqual([
        'rls-disabled: crm.tenant_domains',
        'rls-not-forced: crm.tenant_domains',
        'no-policy: crm.tenant_domains',
      ]);
    });

    it('never exempts ownership or privilege rules', () => {
      const snapshot = safeSnapshot([{ ...domains, appPrivileges: ['SELECT', 'TRUNCATE'] }]);
      snapshot.appOwned = ['table tenant_domains'];
      expect(validateCatalog(snapshot, { exempt })).toEqual([
        'app-owns: table tenant_domains',
        'app-privilege-TRUNCATE: public.tenant_domains',
        'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
        'exempt-table-privilege-spa_app-TRUNCATE: public.tenant_domains',
      ]);
    });

    it.each<[string, Partial<RelationRow>, string[]]>([
      ['spa_app SELECT (table or column)', { appPrivileges: ['SELECT'] }, ['spa_app-SELECT']],
      ['spa_app UPDATE', { appPrivileges: ['UPDATE'] }, ['spa_app-UPDATE']],
      ['spa_relay SELECT', { relayPrivileges: ['SELECT'] }, ['spa_relay-SELECT']],
      ['spa_relay UPDATE', { relayPrivileges: ['UPDATE'] }, ['spa_relay-UPDATE']],
      ['PUBLIC SELECT', { publicPrivileges: ['SELECT'] }, ['PUBLIC-SELECT']],
      ['any other role', { otherGrants: ['spa_platform-SELECT'] }, ['spa_platform-SELECT']],
      ['a column grant', { otherGrants: ['reporting-UPDATE'] }, ['reporting-UPDATE']],
      [
        'all three',
        { appPrivileges: ['INSERT'], relayPrivileges: ['DELETE'], publicPrivileges: ['UPDATE'] },
        ['spa_app-INSERT', 'spa_relay-DELETE', 'PUBLIC-UPDATE'],
      ],
    ])('an exempt table with any privilege (%s) is a problem', (_name, over, expected) => {
      const snapshot = safeSnapshot([{ ...domains, ...over }]);
      expect(validateCatalog(snapshot, { exempt })).toEqual(
        expected.map((e) => `exempt-table-privilege-${e}: public.tenant_domains`),
      );
      // Without the exemption the RLS rules apply instead (and still fail).
      expect(validateCatalog(snapshot)).toContain('rls-disabled: public.tenant_domains');
    });

    it('relay or PUBLIC privileges on a non-exempt tenant table are not this rule', () => {
      const snapshot = safeSnapshot([
        domains,
        newRel({ relayPrivileges: ['SELECT'], publicPrivileges: ['SELECT'] }),
      ]);
      expect(validateCatalog(snapshot, { exempt })).toEqual([]);
    });

    it.each<ListCase>([
      {
        name: 'exemption: no relation',
        lists: { exempt },
        expected: ['stale-exemption: public.tenant_domains'],
      },
      {
        name: 'exemption: relation has no tenant_id',
        lists: { exempt: { 'crm.settings': 'x' }, globals: { 'crm.settings': 'y' } },
        rows: [globalRel({ name: 'settings' })],
        expected: ['stale-exemption: crm.settings'],
      },
      {
        name: 'global: no relation',
        lists: { globals: { 'crm.gone': 'x' } },
        expected: ['stale-global-table: crm.gone'],
      },
      {
        name: 'global: relation has tenant_id',
        lists: { globals: { 'public.tenants': 'x' } },
        expected: ['stale-global-table: public.tenants'],
      },
      {
        name: 'SECURITY DEFINER function not listed',
        lists: {},
        definerFunctions: [definer()],
        expected: [`unlisted-security-definer: ${fn}`],
      },
      {
        name: 'SECURITY DEFINER function listed but owned by a superuser/BYPASSRLS role',
        lists: { definers: { [fn]: 'host routing' } },
        definerFunctions: [definer({ ownerElevated: true })],
        expected: [`security-definer-elevated-owner: ${fn}`],
      },
      {
        name: 'SECURITY DEFINER trigger function without EXECUTE, on a writable relation, not listed',
        lists: {},
        definerFunctions: [definer(trigger)],
        expected: [`unlisted-security-definer: ${fn}`],
      },
      {
        name: 'SECURITY DEFINER trigger function listed but owned by a superuser/BYPASSRLS role',
        lists: { definers: { [fn]: 'copy to history' } },
        definerFunctions: [definer({ ...trigger, ownerElevated: true })],
        expected: [`security-definer-elevated-owner: ${fn}`],
      },
      {
        name: 'definer function listed but neither executable nor fired by a writable trigger',
        lists: { definers: { [fn]: 'host routing' } },
        definerFunctions: [definer({ executable: false })],
        expected: [`stale-definer-function: ${fn}`],
      },
      {
        name: 'definer function: no function',
        lists: { definers: { [fn]: 'host routing' } },
        expected: [`stale-definer-function: ${fn}`],
      },
      {
        name: 'malformed entries',
        lists: {
          exempt: { 'public.tenants': ' ' },
          globals: { settings: 'x' },
          definers: { 'public.f': 'x' },
        },
        expected: [
          'bad-exemption: public.tenants',
          'bad-global-table: settings',
          'bad-definer-function: public.f',
          'stale-definer-function: public.f',
          'stale-global-table: settings',
          // Listed (even malformed), so its privileges are checked as an exempt table's.
          ...CRUD.map((p) => `exempt-table-privilege-spa_app-${p}: public.tenants`),
        ],
      },
    ])('reports $name', ({ lists, rows = [], definerFunctions = [], expected }) => {
      expect(validateCatalog({ ...safeSnapshot(rows), definerFunctions }, lists)).toEqual(expected);
    });

    it('a listed SECURITY DEFINER function owned by an ordinary role passes', () => {
      const snapshot = { ...safeSnapshot(), definerFunctions: [definer()] };
      expect(validateCatalog(snapshot, { definers: { [fn]: 'host routing' } })).toEqual([]);
    });

    it('a listed SECURITY DEFINER trigger function owned by an ordinary role passes', () => {
      const snapshot = { ...safeSnapshot(), definerFunctions: [definer(trigger)] };
      expect(validateCatalog(snapshot, { definers: { [fn]: 'copy to history' } })).toEqual([]);
    });

    it('a SECURITY DEFINER function spa_app can neither call nor fire is out of scope', () => {
      const unreachable = definer({ executable: false, ownerElevated: true });
      expect(validateCatalog({ ...safeSnapshot(), definerFunctions: [unreachable] })).toEqual([]);
    });

    it('the shipped lists are well-formed', () => {
      expect(listProblems(SHIPPED)).toEqual([]);
    });
  });

  it.each([
    { name: 'role missing', patch: { role: null }, expected: ['role-missing: spa_app'] },
    {
      name: 'connected as another role',
      patch: { currentUser: 'spa_migrator' },
      expected: ['not-connected-as-app: spa_migrator'],
    },
    ...ROLE_FLAGS.map((flag) => ({
      name: `own attribute ${flag}`,
      patch: { role: { ...ROLE, [flag]: true } },
      expected: [`role-${flag.toLowerCase()}: spa_app`],
    })),
    {
      name: 'member of an ordinary role (any INHERIT/SET option)',
      patch: { memberOf: [{ ...ROLE, name: 'ops' }] },
      expected: ['role-membership: ops'],
    },
    {
      name: 'member of a predefined role',
      patch: { memberOf: [{ ...ROLE, name: 'pg_write_all_data' }] },
      expected: [
        'role-membership: pg_write_all_data',
        'role-member-of-predefined: pg_write_all_data',
      ],
    },
    ...ROLE_FLAGS.map((flag) => ({
      name: `member of a role with ${flag}`,
      patch: { memberOf: [{ ...ROLE, name: 'ops', [flag]: true }] },
      expected: ['role-membership: ops', `role-${flag.toLowerCase()}: ops`],
    })),
    {
      name: 'member of an owner role',
      patch: { ownedByAppRoles: ['relation tenants (owner spa_migrator)'] },
      expected: ['app-member-of-owner: relation tenants (owner spa_migrator)'],
    },
    {
      name: 'owns objects',
      patch: { appOwned: ['table crm.customers', 'schema crm', 'function crm.f()'] },
      expected: [
        'app-owns: table crm.customers',
        'app-owns: schema crm',
        'app-owns: function crm.f()',
      ],
    },
    {
      name: 'CREATE on a schema',
      patch: { appCreateSchemas: ['crm'] },
      expected: ['app-create-schema: crm'],
    },
    {
      name: 'CREATE and TEMPORARY on the database',
      patch: { databasePrivileges: ['CREATE', 'TEMPORARY'] },
      expected: [
        'app-database-privilege-CREATE: current',
        'app-database-privilege-TEMPORARY: current',
      ],
    },
  ])('fails on spa_app: $name', ({ patch, expected }) => {
    expect(validateCatalog({ ...safeSnapshot(), ...patch })).toEqual(expected);
  });
});
