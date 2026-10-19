// S0-03 RLS safety net (CLAUDE.md invariants 1 and 3). One pure validator over a catalog snapshot:
// the live test feeds it what spa_app reads from pg_catalog of the Compose database; the negative
// tests feed it synthetic rows for each failure mode. So a relation or grant added later without its
// protections turns this suite red, without any test creating real objects (no DDL, no migrator or
// superuser credentials).
//
// Policies are checked structurally: a permissive policy that applies to spa_app may only use the
// exact canonical tenant predicate the migrations write (as pg_get_expr deparses it), and every
// command must be covered by one. Per-table behaviour (rows of tenant B invisible from tenant A) is
// covered by test/isolation.
import { describe, expect, it } from 'vitest';
import { onFreshConnection } from '../support/db.js';

/**
 * Tables WITH a tenant_id column that are exempt from the tenant RLS rules (ENABLE, FORCE, policy):
 * exact `schema.table` → reason. Never exempts ownership, privilege, role or view rules. Empty today.
 * S0-09 adds one line: 'public.tenant_domains': 'Global Host → tenant routing, read before any
 * tenant context exists',
 */
const RLS_EXEMPT: Readonly<Record<string, string>> = {};

/**
 * Relations WITHOUT a tenant_id column that spa_app may access at all: exact `schema.table` → reason.
 * A business table that forgot tenant_id is not listed here, so it fails. Empty today: spa_app can
 * access only tenants and branches. drizzle.__drizzle_migrations is migrator bookkeeping that
 * spa_app cannot access (no grant, no schema USAGE), so it needs no entry; granting it would fail.
 */
const GLOBAL_TABLES: Readonly<Record<string, string>> = {};

const APP_ROLE = 'spa_app';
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
  /** Effective table privileges of spa_app (directly, through PUBLIC or membership). */
  appPrivileges: string[];
}

interface CatalogSnapshot {
  currentUser: string;
  role: RoleRow | null;
  /** Every other role spa_app is a member of, recursively. */
  memberOf: RoleRow[];
  /** CREATE / TEMPORARY that spa_app holds on the current database. */
  databasePrivileges: string[];
  /** Non-system relations of kinds r, p, f, v, m, with or without tenant_id or privileges. */
  relations: RelationRow[];
  /** Every object spa_app owns (pg_shdepend), in any schema, including system ones. */
  appOwned: string[];
  /** Objects, in any schema, owned by another role spa_app is a member of. */
  ownedByAppRoles: string[];
  /** Schemas where spa_app has CREATE. */
  appCreateSchemas: string[];
}

// The predicate of the tenant_isolation policies, as PostgreSQL deparses it. Only this exact form
// passes: `... OR true`, `IS NOT NULL`, other settings, the missing_ok form (returns NULL, an empty
// result instead of an error, which invariant 1 forbids) and other schemas' current_setting fail.
const TENANT_PREDICATES = new Set([
  "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)",
  "(tenant_id = (pg_catalog.current_setting('app.tenant_id'::text))::uuid)",
]);
const isTenantPredicate = (expr: string | null): boolean =>
  expr !== null && TENANT_PREDICATES.has(expr.replace(/\s+/g, ' ').trim());

const POLICY_COMMANDS: Record<PolicyRow['cmd'], readonly Command[]> = {
  '*': COMMANDS,
  r: ['SELECT'],
  a: ['INSERT'],
  w: ['UPDATE'],
  d: ['DELETE'],
};
// What a command needs, explicitly: rows it reads (USING) and rows it writes (WITH CHECK).
const covers = (p: PolicyRow, command: Command): boolean =>
  POLICY_COMMANDS[p.cmd].includes(command) &&
  (command === 'INSERT' || isTenantPredicate(p.using)) &&
  (command === 'SELECT' || command === 'DELETE' || isTenantPredicate(p.check));

function mapProblems(name: string, map: Readonly<Record<string, string>>): string[] {
  return Object.entries(map)
    .filter(([table, reason]) => !/^[^.\s]+\.[^.\s]+$/.test(table) || reason.trim() === '')
    .map(([table]) => `bad-${name}: ${table}`);
}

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

/** Every safety violation in the snapshot as `category: subject`; empty means safe. */
function validateCatalog(
  snapshot: CatalogSnapshot,
  exempt: Readonly<Record<string, string>> = RLS_EXEMPT,
  globals: Readonly<Record<string, string>> = GLOBAL_TABLES,
): string[] {
  const out = [...mapProblems('exemption', exempt), ...mapProblems('global-table', globals)];
  const { role } = snapshot;
  if (!role) out.push(`role-missing: ${APP_ROLE}`);
  else {
    if (snapshot.currentUser !== role.name)
      out.push(`not-connected-as-app: ${snapshot.currentUser}`);
    out.push(...roleProblems(role));
  }
  for (const member of snapshot.memberOf) {
    if (member.name.startsWith('pg_')) out.push(`role-member-of-predefined: ${member.name}`);
    out.push(...roleProblems(member));
  }
  out.push(...snapshot.databasePrivileges.map((p) => `app-database-privilege-${p}: current`));
  out.push(...snapshot.appOwned.map((object) => `app-owns: ${object}`));
  out.push(...snapshot.ownedByAppRoles.map((object) => `app-member-of-owner: ${object}`));
  out.push(...snapshot.appCreateSchemas.map((schema) => `app-create-schema: ${schema}`));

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
    if (!r.hasTenantId || VIEW_KINDS.has(r.kind) || Object.hasOwn(exempt, id)) continue;

    if (!r.rls) out.push(`rls-disabled: ${id}`);
    if (!r.force) out.push(`rls-not-forced: ${id}`);
    // Permissive policies are OR-ed: one whose expression is not the tenant predicate opens the
    // table. A NULL expression is not applicable (USING of INSERT) or falls back to USING.
    const permissive = r.policies.filter((p) => p.appliesToApp && p.permissive);
    for (const p of permissive) {
      if ([p.using, p.check].some((e) => e !== null && !isTenantPredicate(e))) {
        out.push(`non-tenant-permissive-policy: ${id}.${p.name}`);
      }
    }
    if (permissive.length === 0) out.push(`no-policy: ${id}`);
    else {
      for (const command of COMMANDS.filter((c) => !permissive.some((p) => covers(p, c)))) {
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

async function readCatalog(): Promise<CatalogSnapshot> {
  return onFreshConnection(async (query) => {
    const [who] = await query('SELECT current_user AS name');
    const [role] = await query(`SELECT ${ROLE_COLUMNS} FROM pg_roles r WHERE r.rolname = $1`, [
      APP_ROLE,
    ]);
    const memberOf = await query(
      `WITH ${APP} SELECT ${ROLE_COLUMNS} FROM pg_roles r, app
        WHERE r.oid <> app.oid AND pg_has_role(app.oid, r.oid, 'MEMBER') ORDER BY 1`,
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
              ARRAY(SELECT p FROM unnest($2::text[]) AS p
                     WHERE has_table_privilege(app.oid, c.oid, p)) AS "appPrivileges",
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
        WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND ${NON_SYSTEM}
        ORDER BY 1, 2`,
      [APP_ROLE, ALL_PRIVILEGES],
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
    expect(validateCatalog(snapshot)).toEqual([]);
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
  ...over,
});
const safeSnapshot = (extra: RelationRow[] = []): CatalogSnapshot => ({
  currentUser: APP_ROLE,
  role: ROLE,
  memberOf: [],
  databasePrivileges: [],
  relations: [relation(), relation({ name: 'branches' }), ...extra],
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

type Names = Readonly<Record<string, string>>;
interface RelationCase {
  name: string;
  row: RelationRow;
  expected?: string[];
  globals?: Names;
}
interface ListCase {
  name: string;
  exempt: Names;
  globals: Names;
  rows?: RelationRow[];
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
      name: 'ALL policy, USING only',
      row: policies(tenantPolicy({ check: null })),
      expected: missing('INSERT', 'UPDATE'),
    },
    {
      name: 'USING and WITH CHECK split over two ALL policies',
      row: policies(
        tenantPolicy({ name: 'p_read', check: null }),
        tenantPolicy({ name: 'p_write', using: null }),
      ),
      expected: missing('UPDATE'),
    },
    {
      name: 'per-command policies without DELETE',
      row: policies(
        tenantPolicy({ name: 's', cmd: 'r', check: null }),
        tenantPolicy({ name: 'i', cmd: 'a', using: null }),
        tenantPolicy({ name: 'u', cmd: 'w' }),
      ),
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
      'true',
    ].map((expr) => ({
      name: `non-canonical predicate: ${expr}`,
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
      name: `${privilege} on a listed global table`,
      row: globalRel({ name: 'settings', appPrivileges: ['SELECT', privilege] }),
      expected: [`app-privilege-${privilege}: crm.settings`],
      globals: { 'crm.settings': 'global settings' },
    })),
    {
      name: 'business table without tenant_id that spa_app can read',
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
    expect(validateCatalog(safeSnapshot([row]), {}, globals)).toEqual(expected);
  });

  it.each<RelationCase>([
    { name: 'valid tenant table in a non-public schema', row: newRel() },
    { name: 'global table spa_app cannot access, unlisted', row: globalRel({ appPrivileges: [] }) },
    {
      name: 'listed global table',
      row: globalRel({ name: 'settings', appPrivileges: ['SELECT'] }),
      globals: { 'crm.settings': 'global settings' },
    },
    {
      name: 'pg_catalog-qualified canonical predicate',
      row: policies(
        tenantPolicy({
          using: "(tenant_id = (pg_catalog.current_setting('app.tenant_id'::text))::uuid)",
        }),
      ),
    },
    {
      name: 'per-command policies covering every command',
      row: policies(
        tenantPolicy({ name: 's', cmd: 'r', check: null }),
        tenantPolicy({ name: 'i', cmd: 'a', using: null }),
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
    expect(validateCatalog(safeSnapshot([row]), {}, globals)).toEqual([]);
  });

  describe('allowlists', () => {
    const domains = newRel({
      schema: 'public',
      name: 'tenant_domains',
      rls: false,
      force: false,
      policies: [],
    });
    const exempt = { 'public.tenant_domains': 'global Host → tenant routing' };

    it('an exact, reasoned exemption skips only the RLS rules of that table', () => {
      expect(validateCatalog(safeSnapshot([domains]), exempt, {})).toEqual([]);
      // The same name in another schema stays protected.
      const elsewhere = { ...domains, schema: 'crm' };
      expect(validateCatalog(safeSnapshot([domains, elsewhere]), exempt, {})).toEqual([
        'rls-disabled: crm.tenant_domains',
        'rls-not-forced: crm.tenant_domains',
        'no-policy: crm.tenant_domains',
      ]);
    });

    it('never exempts ownership or privilege rules', () => {
      const snapshot = safeSnapshot([{ ...domains, appPrivileges: ['SELECT', 'TRUNCATE'] }]);
      snapshot.appOwned = ['table tenant_domains'];
      expect(validateCatalog(snapshot, exempt, {})).toEqual([
        'app-owns: table tenant_domains',
        'app-privilege-TRUNCATE: public.tenant_domains',
      ]);
    });

    it.each<ListCase>([
      {
        name: 'exemption: no relation',
        exempt,
        globals: {},
        expected: ['stale-exemption: public.tenant_domains'],
      },
      {
        name: 'exemption: relation has no tenant_id',
        exempt: { 'crm.settings': 'x' },
        globals: { 'crm.settings': 'y' },
        rows: [globalRel({ name: 'settings' })],
        expected: ['stale-exemption: crm.settings'],
      },
      {
        name: 'global: no relation',
        exempt: {},
        globals: { 'crm.gone': 'x' },
        expected: ['stale-global-table: crm.gone'],
      },
      {
        name: 'global: relation has tenant_id',
        exempt: {},
        globals: { 'public.tenants': 'x' },
        expected: ['stale-global-table: public.tenants'],
      },
      {
        name: 'malformed entries',
        exempt: { 'public.tenants': ' ' },
        globals: { settings: 'x' },
        expected: [
          'bad-exemption: public.tenants',
          'bad-global-table: settings',
          'stale-global-table: settings',
        ],
      },
    ])('reports $name', ({ exempt: e, globals, rows = [], expected }) => {
      expect(validateCatalog(safeSnapshot(rows), e, globals)).toEqual(expected);
    });

    it('the shipped lists are well-formed', () => {
      expect([
        ...mapProblems('exemption', RLS_EXEMPT),
        ...mapProblems('global-table', GLOBAL_TABLES),
      ]).toEqual([]);
    });
  });

  it.each([
    { name: 'role missing', patch: { role: null }, expected: ['role-missing: spa_app'] },
    {
      name: 'connected as another role',
      patch: { currentUser: 'spa_migrator' },
      expected: ['not-connected-as-app: spa_migrator'],
    },
    ...(['superuser', 'bypassRls', 'createDb', 'createRole', 'replication'] as const).map(
      (flag) => ({
        name: `own attribute ${flag}`,
        patch: { role: { ...ROLE, [flag]: true } },
        expected: [`role-${flag.toLowerCase()}: spa_app`],
      }),
    ),
    {
      name: 'member of a predefined role',
      patch: { memberOf: [{ ...ROLE, name: 'pg_write_all_data' }] },
      expected: ['role-member-of-predefined: pg_write_all_data'],
    },
    ...(['superuser', 'bypassRls', 'createDb', 'createRole', 'replication'] as const).map(
      (flag) => ({
        name: `member of a role with ${flag}`,
        patch: { memberOf: [{ ...ROLE, name: 'ops', [flag]: true }] },
        expected: [`role-${flag.toLowerCase()}: ops`],
      }),
    ),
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
    expect(validateCatalog({ ...safeSnapshot(), ...patch }, {}, {})).toEqual(expected);
  });
});
