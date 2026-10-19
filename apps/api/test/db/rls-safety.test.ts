// S0-03 RLS safety net (CLAUDE.md invariants 1 and 3). One pure validator over a catalog snapshot:
// the live test feeds it what spa_app reads from pg_catalog of the Compose database; the negative
// tests feed it synthetic rows for each failure mode. So a table added later without its protections
// turns this suite red, without any test creating real tables (no DDL, no migrator credentials).
//
// This is a structural safety net, not a proof of arbitrary policy semantics: it checks that a policy
// reads the tenant setting in both USING and WITH CHECK, not what the expression compares it with.
// Per-table behaviour (rows of tenant B invisible from tenant A) is covered by test/isolation.
import { describe, expect, it } from 'vitest';
import { onFreshConnection } from '../support/db.js';

/**
 * Global tables that may have a tenant_id column without tenant RLS: exact `schema.table` → reason.
 * Exempts only the tenant RLS rules, never the ownership or privilege rules. Empty today: every
 * table with tenant_id is tenant-scoped, and drizzle.__drizzle_migrations has no tenant_id.
 * S0-09 adds one line, e.g. 'public.tenant_domains': 'Global Host → tenant routing, read before
 * any tenant context exists',
 */
const RLS_EXEMPT: Readonly<Record<string, string>> = {};

const APP_ROLE = 'spa_app';
const FORBIDDEN_PRIVILEGES = ['TRUNCATE', 'REFERENCES', 'TRIGGER'] as const;

interface PolicyRow {
  name: string;
  permissive: boolean;
  /** Policy roles include PUBLIC or a role spa_app is a member of. */
  appliesToApp: boolean;
  using: string | null;
  check: string | null;
}

interface TableRow {
  schema: string;
  name: string;
  hasTenantId: boolean;
  rls: boolean;
  force: boolean;
  policies: PolicyRow[];
  /** Effective FORBIDDEN_PRIVILEGES spa_app holds (directly, through PUBLIC or membership). */
  appPrivileges: string[];
}

interface CatalogSnapshot {
  role: { name: string; currentUser: string; superuser: boolean; bypassRls: boolean } | null;
  /** Non-system tables (ordinary, partitioned incl. partitions, foreign), with or without tenant_id. */
  tables: TableRow[];
  /** Every object spa_app owns, in any schema, including system ones. */
  appOwned: string[];
  /** Schemas where spa_app has CREATE. */
  appCreateSchemas: string[];
}

// current_setting('app.tenant_id') as PostgreSQL deparses it, optionally schema-qualified. The
// missing_ok form current_setting('app.tenant_id', true) does not match on purpose: it returns NULL
// (empty result) instead of failing when the tenant is missing, which invariant 1 forbids.
const TENANT_SETTING = /(?<![\w$])(?:pg_catalog\.)?current_setting\('app\.tenant_id'(?:::text)?\)/;
const readsTenant = (expr: string | null): boolean => expr !== null && TENANT_SETTING.test(expr);

function exemptionProblems(exempt: Readonly<Record<string, string>>): string[] {
  return Object.entries(exempt)
    .filter(([table, reason]) => !/^[^.\s]+\.[^.\s]+$/.test(table) || reason.trim() === '')
    .map(([table]) => `bad-exemption: ${table}`);
}

/** Every safety violation in the snapshot as `category: subject`; empty means safe. */
function validateCatalog(
  snapshot: CatalogSnapshot,
  exempt: Readonly<Record<string, string>> = RLS_EXEMPT,
): string[] {
  const out = exemptionProblems(exempt);
  const { role } = snapshot;
  if (!role) out.push(`role-missing: ${APP_ROLE}`);
  else {
    if (role.currentUser !== role.name) out.push(`not-connected-as-app: ${role.currentUser}`);
    if (role.superuser) out.push(`role-superuser: ${role.name}`);
    if (role.bypassRls) out.push(`role-bypassrls: ${role.name}`);
  }
  out.push(...snapshot.appOwned.map((object) => `app-owns: ${object}`));
  out.push(...snapshot.appCreateSchemas.map((schema) => `app-create-schema: ${schema}`));
  for (const table of snapshot.tables) {
    const id = `${table.schema}.${table.name}`;
    out.push(...table.appPrivileges.map((privilege) => `app-privilege-${privilege}: ${id}`));
    if (!table.hasTenantId || id in exempt) continue;
    if (!table.rls) out.push(`rls-disabled: ${id}`);
    if (!table.force) out.push(`rls-not-forced: ${id}`);
    const applying = table.policies.filter((p) => p.appliesToApp);
    if (applying.length === 0) out.push(`no-policy: ${id}`);
    else if (!applying.some((p) => readsTenant(p.using) && readsTenant(p.check))) {
      out.push(`no-tenant-policy: ${id}`);
    }
    // Permissive policies are OR-ed: one that ignores the tenant opens the table to every tenant.
    // A NULL expression is either not applicable (USING of INSERT) or falls back to USING.
    for (const p of applying.filter((policy) => policy.permissive)) {
      if (
        (p.using !== null && !readsTenant(p.using)) ||
        (p.check !== null && !readsTenant(p.check))
      ) {
        out.push(`permissive-policy-without-tenant: ${id}.${p.name}`);
      }
    }
  }
  return out;
}

// Reserved PostgreSQL namespaces: catalogs, information_schema, pg_toast, pg_temp_N, ...
const NON_SYSTEM = `n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'`;

async function readCatalog(): Promise<CatalogSnapshot> {
  return onFreshConnection(async (query) => {
    const [role] = await query(
      `SELECT rolname AS name, current_user AS "currentUser", rolsuper AS superuser,
              rolbypassrls AS "bypassRls"
         FROM pg_roles WHERE rolname = $1`,
      [APP_ROLE],
    );
    // pg_class directly (not information_schema, which hides tables without privileges), every
    // non-system schema, kinds r (table), p (partitioned), f (foreign); partitions are kind r.
    const tables = await query(
      `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls,
              c.relforcerowsecurity AS force,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                        AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped)
                AS "hasTenantId",
              ARRAY(SELECT p FROM unnest($2::text[]) AS p
                     WHERE has_table_privilege(r.oid, c.oid, p)) AS "appPrivileges",
              coalesce((SELECT json_agg(json_build_object(
                          'name', pol.polname,
                          'permissive', pol.polpermissive,
                          'appliesToApp', '{0}'::oid[] && pol.polroles OR EXISTS (
                             SELECT 1 FROM unnest(pol.polroles) AS pr(oid)
                              WHERE pr.oid <> 0 AND pg_has_role(r.oid, pr.oid, 'USAGE')),
                          'using', pg_get_expr(pol.polqual, pol.polrelid),
                          'check', pg_get_expr(pol.polwithcheck, pol.polrelid)) ORDER BY pol.polname)
                          FROM pg_policy pol WHERE pol.polrelid = c.oid), '[]') AS policies
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (SELECT oid FROM pg_roles WHERE rolname = $1) AS r
        WHERE c.relkind IN ('r', 'p', 'f') AND ${NON_SYSTEM}
        ORDER BY 1, 2`,
      [APP_ROLE, FORBIDDEN_PRIVILEGES],
    );
    // Ownership in every schema, system ones included: relations of any kind (views, sequences,
    // indexes, ...), schemas, functions, plus anything else pg_shdepend records as owned.
    const owned = await query(
      `WITH app AS (SELECT oid FROM pg_roles WHERE rolname = $1)
       SELECT 'relation ' || c.oid::regclass::text AS object FROM pg_class c, app
        WHERE c.relowner = app.oid
       UNION SELECT 'schema ' || n.nspname FROM pg_namespace n, app WHERE n.nspowner = app.oid
       UNION SELECT 'function ' || p.oid::regprocedure::text FROM pg_proc p, app
        WHERE p.proowner = app.oid
       UNION SELECT pg_describe_object(d.classid, d.objid, d.objsubid) FROM pg_shdepend d, app
        WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = app.oid AND d.deptype = 'o'
          AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
       ORDER BY 1`,
      [APP_ROLE],
    );
    const create = await query(
      `SELECT n.nspname AS schema FROM pg_namespace n, pg_roles r
        WHERE r.rolname = $1 AND has_schema_privilege(r.oid, n.oid, 'CREATE') ORDER BY 1`,
      [APP_ROLE],
    );
    return {
      role: (role as CatalogSnapshot['role']) ?? null,
      tables: tables as unknown as TableRow[],
      appOwned: owned.map((row) => String(row.object)),
      appCreateSchemas: create.map((row) => String(row.schema)),
    };
  });
}

describe('RLS safety net: live catalog', () => {
  it('spa_app is safe and every tenant_id table in every schema has ENABLE + FORCE + tenant policy', async () => {
    const snapshot = await readCatalog();
    // Guard against an empty or wrongly filtered scan passing silently.
    const tenantTables = snapshot.tables
      .filter((t) => t.hasTenantId)
      .map((t) => `${t.schema}.${t.name}`);
    expect(tenantTables).toEqual(expect.arrayContaining(['public.tenants', 'public.branches']));
    expect(snapshot.tables.map((t) => `${t.schema}.${t.name}`)).toContain(
      'drizzle.__drizzle_migrations',
    );
    expect(snapshot.role?.currentUser).toBe(APP_ROLE);
    expect(validateCatalog(snapshot)).toEqual([]);
  });
});

// ---- Synthetic catalog rows: the same validator, every failure mode ----

const TENANT_EXPR = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";
const tenantPolicy = (over: Partial<PolicyRow> = {}): PolicyRow => ({
  name: 'tenant_isolation',
  permissive: true,
  appliesToApp: true,
  using: TENANT_EXPR,
  check: TENANT_EXPR,
  ...over,
});
const table = (over: Partial<TableRow> = {}): TableRow => ({
  schema: 'public',
  name: 'tenants',
  hasTenantId: true,
  rls: true,
  force: true,
  policies: [tenantPolicy()],
  appPrivileges: [],
  ...over,
});
const safeSnapshot = (extra: TableRow[] = []): CatalogSnapshot => ({
  role: { name: APP_ROLE, currentUser: APP_ROLE, superuser: false, bypassRls: false },
  tables: [table(), table({ name: 'branches' }), ...extra],
  appOwned: [],
  appCreateSchemas: [],
});
// A new tenant table in a non-public schema, so a public-only scan could not have caught it.
const newTable = (over: Partial<TableRow> = {}) =>
  table({ schema: 'crm', name: 'customers', ...over });

describe('RLS safety net: validator', () => {
  it.each([
    { name: 'no RLS', row: newTable({ rls: false }), expected: ['rls-disabled: crm.customers'] },
    {
      name: 'no FORCE',
      row: newTable({ force: false }),
      expected: ['rls-not-forced: crm.customers'],
    },
    {
      name: 'neither ENABLE nor FORCE nor policy (a plain CREATE TABLE)',
      row: newTable({ rls: false, force: false, policies: [] }),
      expected: [
        'rls-disabled: crm.customers',
        'rls-not-forced: crm.customers',
        'no-policy: crm.customers',
      ],
    },
    { name: 'no policy', row: newTable({ policies: [] }), expected: ['no-policy: crm.customers'] },
    {
      name: 'USING-only policy',
      row: newTable({ policies: [tenantPolicy({ check: null })] }),
      expected: ['no-tenant-policy: crm.customers'],
    },
    {
      name: 'WITH CHECK-only policy',
      row: newTable({ policies: [tenantPolicy({ using: null })] }),
      expected: ['no-tenant-policy: crm.customers'],
    },
    {
      name: 'USING and WITH CHECK split over two policies',
      row: newTable({
        policies: [
          tenantPolicy({ name: 'p_read', check: null }),
          tenantPolicy({ name: 'p_write', using: null }),
        ],
      }),
      expected: ['no-tenant-policy: crm.customers'],
    },
    ...[
      "(tenant_id = (current_setting('app.branch_id'::text))::uuid)",
      "(tenant_id = (current_setting('app.tenant_id_x'::text))::uuid)",
      "(tenant_id = (current_setting('app.tenant_id'::text, true))::uuid)",
      "(tenant_id = (my_current_setting('app.tenant_id'::text))::uuid)",
      "(note = 'app.tenant_id'::text)",
      'true',
    ].map((expr) => ({
      name: `policy not reading app.tenant_id: ${expr}`,
      row: newTable({ policies: [tenantPolicy({ using: expr, check: expr })] }),
      expected: [
        'no-tenant-policy: crm.customers',
        'permissive-policy-without-tenant: crm.customers.tenant_isolation',
      ],
    })),
    {
      name: 'tenant policy restricted to roles spa_app is not in',
      row: newTable({ policies: [tenantPolicy({ appliesToApp: false })] }),
      expected: ['no-policy: crm.customers'],
    },
    {
      name: 'extra permissive policy ignoring the tenant (OR-ed)',
      row: newTable({
        policies: [tenantPolicy(), tenantPolicy({ name: 'open', using: 'true', check: 'true' })],
      }),
      expected: ['permissive-policy-without-tenant: crm.customers.open'],
    },
    ...FORBIDDEN_PRIVILEGES.map((privilege) => ({
      name: `${privilege} on a global table`,
      row: newTable({
        hasTenantId: false,
        rls: false,
        force: false,
        policies: [],
        appPrivileges: [privilege],
      }),
      expected: [`app-privilege-${privilege}: crm.customers`],
    })),
  ])('fails: $name', ({ row, expected }) => {
    expect(validateCatalog(safeSnapshot([row]), {})).toEqual(expected);
  });

  it.each([
    { name: 'valid tenant table in a non-public schema', row: newTable() },
    {
      name: 'global table without tenant_id',
      row: newTable({ hasTenantId: false, rls: false, force: false, policies: [] }),
    },
    {
      name: 'tenant policy with schema-qualified current_setting',
      row: newTable({
        policies: [
          tenantPolicy({
            using: "(tenant_id = (pg_catalog.current_setting('app.tenant_id'))::uuid)",
          }),
        ],
      }),
    },
    {
      name: 'restrictive non-tenant policy next to the tenant policy (AND-ed)',
      row: newTable({
        policies: [
          tenantPolicy(),
          tenantPolicy({ name: 'r', permissive: false, using: 'true', check: null }),
        ],
      }),
    },
    {
      name: 'policy for an unrelated role ignoring the tenant',
      row: newTable({
        policies: [
          tenantPolicy(),
          tenantPolicy({ name: 'other', appliesToApp: false, using: 'true' }),
        ],
      }),
    },
  ])('passes: $name', ({ row }) => {
    expect(validateCatalog(safeSnapshot([row]), {})).toEqual([]);
  });

  describe('exemptions', () => {
    const unprotected = newTable({
      schema: 'public',
      name: 'tenant_domains',
      rls: false,
      force: false,
      policies: [],
    });

    it('an exact, reasoned entry exempts only that table from the RLS rules', () => {
      const exempt = { 'public.tenant_domains': 'global Host → tenant routing' };
      expect(validateCatalog(safeSnapshot([unprotected]), exempt)).toEqual([]);
      // The same name in another schema stays protected.
      const elsewhere = { ...unprotected, schema: 'crm' };
      expect(validateCatalog(safeSnapshot([unprotected, elsewhere]), exempt)).toEqual([
        'rls-disabled: crm.tenant_domains',
        'rls-not-forced: crm.tenant_domains',
        'no-policy: crm.tenant_domains',
      ]);
    });

    it('never exempts ownership or privilege rules', () => {
      const exempt = { 'public.tenant_domains': 'global Host → tenant routing' };
      const snapshot = safeSnapshot([{ ...unprotected, appPrivileges: ['TRUNCATE'] }]);
      snapshot.appOwned = ['relation tenant_domains'];
      expect(validateCatalog(snapshot, exempt)).toEqual([
        'app-owns: relation tenant_domains',
        'app-privilege-TRUNCATE: public.tenant_domains',
      ]);
    });

    it.each([
      { name: 'empty reason', key: 'public.tenant_domains', reason: ' ' },
      { name: 'unqualified name', key: 'tenant_domains', reason: 'global routing' },
    ])('rejects a malformed entry: $name', ({ key, reason }) => {
      expect(validateCatalog(safeSnapshot(), { [key]: reason })).toEqual([`bad-exemption: ${key}`]);
    });

    it('the shipped exemption list is well-formed', () => {
      expect(exemptionProblems(RLS_EXEMPT)).toEqual([]);
    });
  });

  it.each([
    {
      name: 'role missing',
      patch: { role: null },
      expected: ['role-missing: spa_app'],
    },
    {
      name: 'connected as another role',
      patch: {
        role: { name: APP_ROLE, currentUser: 'spa_migrator', superuser: false, bypassRls: false },
      },
      expected: ['not-connected-as-app: spa_migrator'],
    },
    {
      name: 'superuser',
      patch: { role: { name: APP_ROLE, currentUser: APP_ROLE, superuser: true, bypassRls: false } },
      expected: ['role-superuser: spa_app'],
    },
    {
      name: 'BYPASSRLS',
      patch: { role: { name: APP_ROLE, currentUser: APP_ROLE, superuser: false, bypassRls: true } },
      expected: ['role-bypassrls: spa_app'],
    },
    {
      name: 'owns objects',
      patch: { appOwned: ['relation crm.customers', 'schema crm', 'function crm.f()'] },
      expected: [
        'app-owns: relation crm.customers',
        'app-owns: schema crm',
        'app-owns: function crm.f()',
      ],
    },
    {
      name: 'CREATE on a schema',
      patch: { appCreateSchemas: ['crm'] },
      expected: ['app-create-schema: crm'],
    },
  ])('fails on spa_app: $name', ({ patch, expected }) => {
    expect(validateCatalog({ ...safeSnapshot(), ...patch }, {})).toEqual(expected);
  });
});
