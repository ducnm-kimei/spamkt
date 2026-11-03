// S0-03 / S1-01 RLS safety net (CLAUDE.md invariants 1, 3 and 8). One pure validator
// (test/support/db-catalog-validator.ts) over one catalog snapshot (test/support/db-catalog.ts):
// the live test feeds it what spa_app reads from pg_catalog of the Compose test database; the
// synthetic tests below feed it rows for each failure mode; the rollback fixtures of
// test/support/db-catalog-fixtures.ts (make test-sql) create each violation for real as
// spa_migrator or the superuser and feed it the same snapshot. This file uses spa_app only.
import { describe, expect, it } from 'vitest';
import {
  readCatalog,
  SIGNATURE_SQL,
  type CatalogSnapshot,
  type DefinerRow,
  type GrantRow,
  type PolicyRow,
  type RelationRow,
  type RoleRow,
} from '../support/db-catalog.js';
import { FUNCTION_KEY, listProblems, validateCatalog } from '../support/db-catalog-validator.js';
import {
  APP_ROLE,
  FORBIDDEN_PRIVILEGES,
  GATEWAY_ROLE,
  PLATFORM_ROLE,
  PRIVILEGE_CONTRACT,
  RELAY_ROLE,
  RUNTIME_ROLES,
  SHIPPED,
  SHIPPED_OPTIONS,
  TENANT_SHAPE,
  type Lists,
  type Names,
} from '../support/db-safety-contract.js';
import { onFreshConnection } from '../support/db.js';

const sorted = (list: string[]) => [...list].sort();

describe('RLS safety net: live catalog', () => {
  it('runtime roles are safe and every relation in every schema is protected', async () => {
    const snapshot = await readCatalog((text) => onFreshConnection((query) => query(text)));
    // Guard against an empty or wrongly filtered scan passing silently.
    const byId = new Map(snapshot.relations.map((r) => [`${r.schema}.${r.name}`, r]));
    for (const id of ['public.tenants', 'public.branches']) {
      expect(byId.get(id)).toMatchObject({
        hasTenantId: true,
        tenantIdType: 'uuid',
        tenantIdNotNull: true,
        rls: true,
        force: true,
      });
    }
    // Seen although spa_app has no grant or schema USAGE there: the scan is not limited by
    // privileges or schema.
    expect(byId.get('drizzle.__drizzle_migrations')).toMatchObject({ hasTenantId: false });
    expect(snapshot.sequences.map((s) => s.id)).toContain('drizzle.__drizzle_migrations_id_seq');
    expect(snapshot.currentUser).toBe(APP_ROLE);
    expect(snapshot.roles.map((r) => r.name).sort()).toEqual(
      RUNTIME_ROLES.map((r) => r.name).sort(),
    );
    // The one RLS exemption (S0-09a): no RLS; no privilege for spa_app, PUBLIC or anyone else
    // (spa_app goes through the listed definer function, owned by an ordinary role), only
    // spa_platform's table-level SELECT, INSERT, DELETE (S1-03b, migration 0008).
    expect(byId.get('public.tenant_domains')).toMatchObject({
      hasTenantId: true,
      tenantIdType: 'uuid',
      rls: false,
      publicPrivileges: [],
      otherGrants: [],
    });
    expect(
      byId
        .get('public.tenant_domains')
        ?.grants.map((g) => `${g.role}-${g.privilege}-${g.column ?? '*'}-${g.grantable}`)
        .sort(),
    ).toEqual([`${PLATFORM_ROLE}-SELECT-*-false`]); // INSERT and DELETE revoked in 0030 (S1-16o)
    // spa_platform on tenants: no INSERT (revoked in 0027, S1-16i; provision_tenant creates tenants) and no UPDATE (revoked in
    // 0029, S1-16n2; the lifecycle definers change status), only SELECT of the directory columns (S1-06c, 0019
    // id; S1-16b, 0023 slug, name, status, created_at, updated_at; the reviewed platform_directory
    // exception; never tenant_id or settings). The tenant policy itself applies to spa_app and
    // spa_migrator only since 0019.
    const tenants = byId.get('public.tenants');
    expect(tenants?.grants.filter((g) => g.role === PLATFORM_ROLE)).toEqual([
      ...['created_at', 'id', 'name', 'slug', 'status', 'updated_at'].flatMap((c) =>
        grants(PLATFORM_ROLE, ['SELECT'], c),
      ),
    ]);
    expect(tenants?.policies.find((p) => p.name === 'tenant_isolation')?.appliesTo).not.toContain(
      PLATFORM_ROLE,
    );
    expect(
      tenants?.policies
        .filter((p) => p.appliesTo.includes(PLATFORM_ROLE))
        .map((p) => p.name)
        .sort(),
    ).toEqual(['platform_directory']);
    // The reviewed exception stays exactly what was reviewed: SELECT only, spa_platform only.
    expect(tenants?.policies.find((p) => p.name === 'platform_directory')).toEqual({
      name: 'platform_directory',
      cmd: 'r',
      permissive: true,
      appliesTo: [PLATFORM_ROLE],
      using: 'true',
      check: null,
    });
    // subscriptions (S1-16b, 0023): platform_directory alone for spa_platform (its insert/update
    // policies went in 0029), the tenant policy for spa_app and spa_migrator only; SELECT of every
    // column, no write.
    const subscriptions = byId.get('public.subscriptions');
    expect(subscriptions?.rls).toBe(true);
    expect(
      subscriptions?.policies.find((p) => p.name === 'tenant_isolation')?.appliesTo,
    ).not.toContain(PLATFORM_ROLE);
    expect(
      subscriptions?.policies
        .filter((p) => p.appliesTo.includes(PLATFORM_ROLE))
        .map((p) => `${p.name}:${p.cmd}`)
        .sort(),
    ).toEqual(['platform_directory:r']);
    expect(subscriptions?.policies.find((p) => p.name === 'platform_directory')).toEqual({
      name: 'platform_directory',
      cmd: 'r',
      permissive: true,
      appliesTo: [PLATFORM_ROLE],
      using: 'true',
      check: null,
    });
    expect(subscriptions?.grants.filter((g) => g.role === PLATFORM_ROLE)).toEqual([
      ...[
        'branch_quota',
        'created_at',
        'ends_at',
        'id',
        'plan_id',
        'starts_at',
        'tenant_id',
        'updated_at',
        'used_branches',
        'used_users',
        'user_quota',
      ].flatMap((c) => grants(PLATFORM_ROLE, ['SELECT'], c)),
    ]);
    // Relay privileges are read for spa_relay explicitly, not for the connected role.
    expect(byId.get('public.outbox_events')?.grants).toContainEqual({
      role: RELAY_ROLE,
      privilege: 'UPDATE',
      column: 'published_at',
      grantable: false,
    });
    expect(snapshot.definerFunctions).toContainEqual({
      signature: 'public.lookup_tenant(text)',
      ownerElevated: false,
      executableBy: [APP_ROLE],
      triggerOn: [],
    });
    // Audit partitions are linked to their parent (trigger reachability).
    expect(snapshot.partitions.map((p) => p.parent)).toContain('public.audit_logs');
    // The only default ACL is 010-roles.sh revoking EXECUTE on functions from PUBLIC.
    expect(snapshot.defaultAcls).toEqual([
      {
        role: 'spa_migrator',
        schema: null,
        type: 'f',
        grantee: 'spa_migrator',
        privilege: 'EXECUTE',
      },
    ]);

    // The reference policy: if a PostgreSQL upgrade deparses it differently, only this fails;
    // update TENANT_SHAPE after checking the new form.
    const reference = byId
      .get('public.tenants')
      ?.policies.find((p) => p.name === 'tenant_isolation');
    expect(reference?.using, 'deparsed tenant_isolation USING').toMatch(TENANT_SHAPE);
    expect(reference?.check, 'deparsed tenant_isolation WITH CHECK').toMatch(TENANT_SHAPE);
    const accepted = new Set([reference!.using!, reference!.check!]);

    expect(
      validateCatalog(snapshot, {
        ...SHIPPED_OPTIONS,
        accepted,
        connectedAs: APP_ROLE,
      }),
    ).toEqual([]);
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
const grants = (role: string, privileges: string[], column: string | null = null): GrantRow[] =>
  privileges.map((privilege) => ({ role, privilege, column, grantable: false }));
const role = (name: string, over: Partial<RoleRow> = {}): RoleRow => ({
  name,
  superuser: false,
  bypassRls: false,
  createDb: false,
  createRole: false,
  replication: false,
  memberOf: [],
  databasePrivileges: [],
  owned: [],
  ownedByMemberships: [],
  createSchemas: [],
  ...over,
});
const ROLE_FLAGS = ['superuser', 'bypassRls', 'createDb', 'createRole', 'replication'] as const;
const tenantPolicy = (over: Partial<PolicyRow> = {}): PolicyRow => ({
  name: 'tenant_isolation',
  cmd: '*',
  permissive: true,
  appliesTo: [APP_ROLE, RELAY_ROLE],
  using: TENANT_EXPR,
  check: TENANT_EXPR,
  ...over,
});
type RelationInput = Partial<RelationRow> & { app?: string[]; relay?: string[] };
const relation = ({ app = CRUD, relay = [], ...over }: RelationInput = {}): RelationRow => ({
  schema: 'public',
  name: 'tenants',
  kind: 'r',
  hasTenantId: true,
  tenantIdType: 'uuid',
  tenantIdNotNull: true,
  rls: true,
  force: true,
  securityInvoker: false,
  policies: [tenantPolicy()],
  grants: [...grants(APP_ROLE, app), ...grants(RELAY_ROLE, relay)],
  publicPrivileges: [],
  otherGrants: [],
  ...over,
});
const safeSnapshot = (extra: RelationRow[] = []): CatalogSnapshot => ({
  currentUser: APP_ROLE,
  roles: RUNTIME_ROLES.map((r) => role(r.name)),
  relations: [relation(), relation({ name: 'branches' }), ...extra],
  sequences: [],
  definerFunctions: [],
  partitions: [],
  cascades: [],
  tenantSettings: [],
  sessionTenantId: null,
  functionTenantSettings: [],
  defaultAcls: [],
});
// A new relation in a non-public schema, so a public-only scan could not have caught it.
const newRel = (over: RelationInput = {}) =>
  relation({ schema: 'crm', name: 'customers', ...over });
const globalRel = (over: RelationInput = {}) =>
  newRel({
    hasTenantId: false,
    tenantIdType: null,
    tenantIdNotNull: false,
    rls: false,
    force: false,
    policies: [],
    ...over,
  });
const policies = (...list: PolicyRow[]) => newRel({ policies: list });
const missing = (...commands: string[]) =>
  commands.map((c) => `no-tenant-policy-spa_app-${c}: crm.customers`);
const ALL_MISSING = missing('SELECT', 'INSERT', 'UPDATE', 'DELETE');
const nonTenant = (name = 'tenant_isolation') =>
  `non-tenant-permissive-policy: crm.customers.${name}`;
const notExplicit = (name = 'tenant_isolation') => `policy-not-explicit: crm.customers.${name}`;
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
      row: newRel({ rls: false, force: false, policies: [], app: [] }),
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
      row: policies(tenantPolicy({ appliesTo: [RELAY_ROLE] })),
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
        app: ['SELECT', 'INSERT'],
      }),
      expected: missing('INSERT'),
    },
    {
      name: 'per-command policies without DELETE',
      row: policies(selectPolicy, insertPolicy, tenantPolicy({ name: 'u', cmd: 'w' })),
      expected: missing('DELETE'),
    },
    {
      name: 'ALL policy with USING only (no reliance on the WITH CHECK fallback)',
      row: policies(tenantPolicy({ check: null })),
      expected: [notExplicit(), ...missing('INSERT', 'UPDATE')],
    },
    {
      name: 'UPDATE policy with USING only',
      row: policies(
        selectPolicy,
        insertPolicy,
        tenantPolicy({ name: 'u', cmd: 'w', check: null }),
        tenantPolicy({ name: 'd', cmd: 'd', check: null }),
      ),
      expected: [notExplicit('u'), ...missing('UPDATE')],
    },
    {
      name: 'USING and WITH CHECK split over two ALL policies',
      row: policies(
        tenantPolicy({ name: 'p_read', check: null }),
        tenantPolicy({ name: 'p_write', using: null }),
      ),
      expected: [notExplicit('p_read'), notExplicit('p_write'), ...missing('UPDATE')],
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
    {
      name: 'non-tenant policy for spa_relay only (USING true)',
      row: policies(
        tenantPolicy(),
        tenantPolicy({
          name: 'relay_open',
          cmd: 'r',
          appliesTo: [RELAY_ROLE],
          using: 'true',
          check: null,
        }),
      ),
      expected: [nonTenant('relay_open')],
    },
    {
      name: 'spa_relay privilege without a policy applying to it',
      row: newRel({ policies: [tenantPolicy({ appliesTo: [APP_ROLE] })], relay: ['SELECT'] }),
      expected: ['no-tenant-policy-spa_relay-SELECT: crm.customers'],
    },
    {
      name: 'tenant_id of another type',
      row: newRel({ tenantIdType: 'text' }),
      expected: ['tenant-id-not-uuid: crm.customers'],
    },
    {
      name: 'nullable tenant_id',
      row: newRel({ tenantIdNotNull: false }),
      expected: ['tenant-id-nullable: crm.customers'],
    },
    {
      name: 'nullable tenant_id on a partition nobody can access',
      row: newRel({ name: 'customers_p1', tenantIdNotNull: false, app: [] }),
      expected: ['tenant-id-nullable: crm.customers_p1'],
    },
    {
      name: 'foreign table with tenant_id',
      row: newRel({ kind: 'f', rls: false, force: false, policies: [], app: [] }),
      expected: [
        'foreign-table-with-tenant-id: crm.customers',
        'no-policy: crm.customers',
        'rls-disabled: crm.customers',
        'rls-not-forced: crm.customers',
      ],
    },
    ...[...FORBIDDEN_PRIVILEGES].map((privilege) => ({
      name: `${privilege} on a listed global table`,
      row: globalRel({ name: 'settings', app: ['SELECT', privilege] }),
      expected: [`forbidden-privilege-spa_app-${privilege}: crm.settings`],
      globals: { 'crm.settings': 'global settings' },
    })),
    {
      name: 'business table without tenant_id that spa_app can read (table or column grant)',
      row: globalRel({ app: ['SELECT'] }),
      expected: ['unlisted-global: crm.customers'],
    },
    {
      name: 'business table without tenant_id that only spa_relay can read',
      row: globalRel({ app: [], relay: ['SELECT'] }),
      expected: ['unlisted-global: crm.customers'],
    },
    {
      name: 'view without security_invoker',
      row: globalRel({ kind: 'v', name: 'v', app: ['SELECT'] }),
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
        app: ['SELECT'],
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
        app: ['SELECT'],
      }),
      expected: ['matview-with-tenant-data: crm.mv'],
    },
    {
      name: 'matview without tenant_id, not listed',
      row: globalRel({ kind: 'm', name: 'mv', app: ['SELECT'] }),
      expected: ['unlisted-global: crm.mv'],
    },
  ])('fails: $name', ({ row, expected = [], globals = {} }) => {
    expect(validateCatalog(safeSnapshot([row]), { lists: { globals } })).toEqual(sorted(expected));
  });

  it.each<RelationCase>([
    { name: 'valid tenant table in a non-public schema', row: newRel() },
    {
      name: 'append-only table: SELECT + INSERT granted, SELECT + INSERT policies',
      row: newRel({ policies: [selectPolicy, insertPolicy], app: ['SELECT', 'INSERT'] }),
    },
    {
      name: 'tenant table spa_app has no privilege on, with a policy',
      row: newRel({ policies: [selectPolicy], app: [] }),
    },
    { name: 'global table no runtime role can access, unlisted', row: globalRel({ app: [] }) },
    {
      name: 'listed global table',
      row: globalRel({ name: 'settings', app: ['SELECT'] }),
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
      name: 'policy for a role that is not a runtime role, ignoring the tenant',
      row: policies(tenantPolicy(), tenantPolicy({ name: 'other', appliesTo: [], using: 'true' })),
    },
    {
      name: 'spa_relay privilege covered by a tenant policy applying to it (PUBLIC)',
      row: newRel({ relay: ['SELECT'] }),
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
        tenantIdNotNull: false,
      }),
    },
    {
      name: 'matview spa_app cannot access',
      row: newRel({ kind: 'm', name: 'mv', app: [] }),
    },
  ])('passes: $name', ({ row, globals = {} }) => {
    expect(validateCatalog(safeSnapshot([row]), { lists: { globals } })).toEqual([]);
  });

  it('accepts the exact live reference deparse, and only that, besides TENANT_SHAPE', () => {
    const upgraded = "(tenant_id = CAST(current_setting('app.tenant_id') AS uuid))";
    const row = policies(tenantPolicy({ using: upgraded, check: upgraded }));
    expect(validateCatalog(safeSnapshot([row]), { accepted: new Set([upgraded]) })).toEqual([]);
    expect(validateCatalog(safeSnapshot([row]))).toEqual(sorted([nonTenant(), ...ALL_MISSING]));
  });

  describe('settings, sequences and default privileges', () => {
    it.each<[string, Partial<CatalogSnapshot>, string[]]>([
      [
        'database default',
        { tenantSettings: ['all roles in current database'] },
        ['tenant-setting: all roles in current database'],
      ],
      ['role default', { tenantSettings: ['role spa_app'] }, ['tenant-setting: role spa_app']],
      [
        'function SET clause (invoker or definer)',
        { functionTenantSettings: ['public.f()'] },
        ['function-tenant-setting: public.f()'],
      ],
      [
        'sequence privilege of a runtime role or PUBLIC',
        { sequences: [{ id: 'public.s', grants: ['PUBLIC-USAGE', 'spa_app-USAGE'] }] },
        ['sequence-privilege-PUBLIC-USAGE: public.s', 'sequence-privilege-spa_app-USAGE: public.s'],
      ],
      [
        'default ACL granting to another role',
        {
          defaultAcls: [
            {
              role: 'spa_migrator',
              schema: 'public',
              type: 'r',
              grantee: 'spa_app',
              privilege: 'SELECT',
            },
            {
              role: 'spa_migrator',
              schema: null,
              type: 'f',
              grantee: 'PUBLIC',
              privilege: 'EXECUTE',
            },
          ],
        },
        [
          'default-acl: spa_migrator * f PUBLIC-EXECUTE',
          'default-acl: spa_migrator public r spa_app-SELECT',
        ],
      ],
    ])('fails: %s', (_name, patch, expected) => {
      expect(validateCatalog({ ...safeSnapshot(), ...patch })).toEqual(sorted(expected));
    });

    it('passes: the owner-only function EXECUTE default ACL and a listed sequence privilege', () => {
      const snapshot = {
        ...safeSnapshot(),
        defaultAcls: [
          {
            role: 'spa_migrator',
            schema: null,
            type: 'f',
            grantee: 'spa_migrator',
            privilege: 'EXECUTE',
          },
        ],
        sequences: [{ id: 'public.s', grants: ['spa_app-USAGE'] }],
      };
      expect(validateCatalog(snapshot, { sequences: { 'public.s': ['spa_app-USAGE'] } })).toEqual(
        [],
      );
      expect(
        validateCatalog(safeSnapshot(), { sequences: { 'public.s': ['spa_app-USAGE'] } }),
      ).toEqual(['stale-sequence-contract: public.s']);
      // Both ways: an allowed privilege that is no longer held is reported too.
      const revoked = { ...safeSnapshot(), sequences: [{ id: 'public.s', grants: [] }] };
      expect(validateCatalog(revoked, { sequences: { 'public.s': ['spa_app-USAGE'] } })).toEqual([
        'missing-sequence-privilege-spa_app-USAGE: public.s',
      ]);
    });

    it('fails on app.tenant_id in the reading session (ALTER SYSTEM, postgresql.conf, ...)', () => {
      const snapshot = {
        ...safeSnapshot(),
        sessionTenantId: '00000000-0000-7000-8000-000000000001',
      };
      expect(validateCatalog(snapshot)).toEqual(['tenant-setting: current session']);
      // '' is what a placeholder reverts to after a rolled-back SET: no default.
      expect(validateCatalog({ ...safeSnapshot(), sessionTenantId: '' })).toEqual([]);
    });
  });

  describe('privilege contract', () => {
    const contract = {
      [APP_ROLE]: {
        'public.tenants': { table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const },
        'public.branches': { table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const },
        'public.keys': { table: ['SELECT'] as const, columns: { UPDATE: ['wrapped'] } },
      },
      [RELAY_ROLE]: {},
    };
    const keys = (over: RelationInput = {}) =>
      relation({
        name: 'keys',
        app: ['SELECT'],
        grants: [...grants(APP_ROLE, ['SELECT']), ...grants(APP_ROLE, ['UPDATE'], 'wrapped')],
        ...over,
      });

    it('passes when every runtime role holds exactly its contract', () => {
      expect(validateCatalog(safeSnapshot([keys()]), { contract })).toEqual([]);
    });

    it.each<[string, GrantRow[], string[]]>([
      [
        'an extra table privilege',
        [...grants(APP_ROLE, ['SELECT', 'DELETE']), ...grants(APP_ROLE, ['UPDATE'], 'wrapped')],
        ['privilege-spa_app-DELETE: public.keys'],
      ],
      [
        'a table-wide grant where only a column is allowed',
        grants(APP_ROLE, ['SELECT', 'UPDATE']),
        ['privilege-spa_app-UPDATE: public.keys'],
      ],
      [
        'a column outside the allowed ones',
        [
          ...grants(APP_ROLE, ['SELECT']),
          ...grants(APP_ROLE, ['UPDATE'], 'wrapped'),
          ...grants(APP_ROLE, ['UPDATE'], 'key_version'),
        ],
        ['column-privilege-spa_app-UPDATE: public.keys.key_version'],
      ],
      [
        'a grant option',
        [
          { role: APP_ROLE, privilege: 'SELECT', column: null, grantable: true },
          ...grants(APP_ROLE, ['UPDATE'], 'wrapped'),
        ],
        ['grant-option-spa_app-SELECT: public.keys'],
      ],
      [
        'a privilege of a role with an empty contract (PUBLIC or membership included)',
        [
          ...grants(APP_ROLE, ['SELECT']),
          ...grants(APP_ROLE, ['UPDATE'], 'wrapped'),
          ...grants(RELAY_ROLE, ['SELECT']),
        ],
        ['privilege-spa_relay-SELECT: public.keys'],
      ],
      [
        'a listed privilege that is missing',
        grants(APP_ROLE, ['SELECT']),
        ['missing-column-privilege-spa_app-UPDATE: public.keys.wrapped'],
      ],
    ])('fails: %s', (_name, held, expected) => {
      expect(validateCatalog(safeSnapshot([keys({ grants: held })]), { contract })).toEqual(
        sorted(expected),
      );
    });

    it('spa_platform: required; holds exactly its contract, under a tenant policy', () => {
      const listed = {
        ...contract,
        [PLATFORM_ROLE]: { 'public.tenants': { table: ['INSERT'] as const } },
      };
      const withInsert = (appliesTo = [APP_ROLE, RELAY_ROLE, PLATFORM_ROLE]) => {
        const snapshot = safeSnapshot([keys()]);
        snapshot.relations[0]!.grants.push(...grants(PLATFORM_ROLE, ['INSERT']));
        snapshot.relations[0]!.policies = [tenantPolicy({ appliesTo })];
        return snapshot;
      };
      expect(validateCatalog(withInsert(), { contract: listed })).toEqual([]);
      // Listed, but no tenant policy applies to it: still a problem.
      expect(validateCatalog(withInsert([APP_ROLE, RELAY_ROLE]), { contract: listed })).toEqual([
        'no-tenant-policy-spa_platform-INSERT: public.tenants',
      ]);
      expect(validateCatalog(withInsert(), { contract })).toEqual([
        'privilege-spa_platform-INSERT: public.tenants',
      ]);
      expect(validateCatalog(safeSnapshot([keys()]), { contract: listed })).toEqual([
        'missing-privilege-spa_platform-INSERT: public.tenants',
      ]);
      const absent = safeSnapshot([keys()]);
      absent.roles = absent.roles.filter((r) => r.name !== PLATFORM_ROLE);
      expect(validateCatalog(absent, { contract })).toEqual(['role-missing: spa_platform']);
    });

    it('the shipped contract is well-formed and keeps TRUNCATE, REFERENCES, TRIGGER out', () => {
      expect(listProblems(SHIPPED, PRIVILEGE_CONTRACT)).toEqual([]);
      const bad = {
        [APP_ROLE]: {
          'public.t': { table: ['TRUNCATE' as const], columns: { REFERENCES: ['id'] } },
          t: {},
        },
        ops: {},
      };
      expect(listProblems({ exempt: {}, globals: {}, definers: {}, policies: {} }, bad)).toEqual([
        'bad-contract-spa_app-TRUNCATE: public.t',
        'bad-contract-spa_app-REFERENCES: public.t',
        'bad-contract-relation: spa_app t',
        'bad-contract-role: ops',
      ]);
    });
  });

  describe('allowlists', () => {
    const domains = newRel({
      schema: 'public',
      name: 'tenant_domains',
      rls: false,
      force: false,
      policies: [],
      app: [],
    });
    const exempt = { 'public.tenant_domains': 'global Host → tenant routing' };
    const fn = 'public.lookup_tenant(text)';
    const definer = (over: Partial<DefinerRow> = {}): DefinerRow => ({
      signature: fn,
      ownerElevated: false,
      executableBy: [APP_ROLE],
      triggerOn: [],
      ...over,
    });
    const notes = newRel({ name: 'notes' });
    const trigger = { executableBy: [], triggerOn: ['crm.notes'] };

    it('an exact, reasoned exemption skips only the RLS rules of that table', () => {
      expect(validateCatalog(safeSnapshot([domains]), { lists: { exempt } })).toEqual([]);
      // The same name in another schema stays protected.
      const elsewhere = { ...domains, schema: 'crm' };
      expect(validateCatalog(safeSnapshot([domains, elsewhere]), { lists: { exempt } })).toEqual([
        'no-policy: crm.tenant_domains',
        'rls-disabled: crm.tenant_domains',
        'rls-not-forced: crm.tenant_domains',
      ]);
    });

    it('never exempts ownership, privilege or tenant_id type rules', () => {
      const snapshot = safeSnapshot([
        { ...domains, grants: grants(APP_ROLE, ['SELECT', 'TRUNCATE']), tenantIdNotNull: false },
      ]);
      snapshot.roles[0] = role(APP_ROLE, { owned: ['table tenant_domains'] });
      expect(validateCatalog(snapshot, { lists: { exempt } })).toEqual(
        sorted([
          'owns-spa_app: table tenant_domains',
          'forbidden-privilege-spa_app-TRUNCATE: public.tenant_domains',
          'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
          'exempt-table-privilege-spa_app-TRUNCATE: public.tenant_domains',
          'tenant-id-nullable: public.tenant_domains',
        ]),
      );
    });

    it('passes only the table-level privileges the contract lists on an exempt table', () => {
      const listed = {
        [PLATFORM_ROLE]: {
          'public.tenant_domains': { table: ['SELECT', 'INSERT', 'DELETE'] as const },
        },
      };
      const held = (g: GrantRow[]) => ({
        ...safeSnapshot(),
        relations: [{ ...domains, grants: g }],
      });
      const platform = grants(PLATFORM_ROLE, ['SELECT', 'INSERT', 'DELETE']);
      const options = { lists: { exempt }, contract: listed };
      expect(validateCatalog(held(platform), options)).toEqual([]);
      expect(
        validateCatalog(
          held([
            ...platform,
            ...grants(PLATFORM_ROLE, ['UPDATE']),
            ...grants(PLATFORM_ROLE, ['UPDATE'], 'hostname'),
            ...grants(APP_ROLE, ['SELECT']),
          ]),
          options,
        ),
      ).toEqual(
        sorted([
          'column-privilege-spa_platform-UPDATE: public.tenant_domains.hostname',
          'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
          'exempt-table-privilege-spa_platform-UPDATE: public.tenant_domains',
          'privilege-spa_app-SELECT: public.tenant_domains',
          'privilege-spa_platform-UPDATE: public.tenant_domains',
        ]),
      );
      // Without a contract, every privilege on an exempt table is a problem.
      expect(validateCatalog(held(platform), { lists: { exempt } })).toHaveLength(3);
      // Listing spa_app (or spa_relay) on an exempt table is itself a contract error, and the
      // grant still fails: only spa_platform may hold a privilege there.
      const app = {
        ...listed,
        [APP_ROLE]: { 'public.tenant_domains': { table: ['SELECT'] as const } },
      };
      expect(
        validateCatalog(held([...platform, ...grants(APP_ROLE, ['SELECT'])]), {
          lists: { exempt },
          contract: app,
        }),
      ).toEqual([
        'bad-contract-exempt-spa_app: public.tenant_domains',
        'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
      ]);
      expect(listProblems({ exempt, globals: {}, definers: {}, policies: {} }, app)).toEqual([
        'bad-contract-exempt-spa_app: public.tenant_domains',
      ]);
    });

    it.each<[string, Partial<RelationRow>, string[]]>([
      [
        'spa_app SELECT (table or column)',
        { grants: grants(APP_ROLE, ['SELECT']) },
        ['spa_app-SELECT'],
      ],
      ['spa_relay UPDATE', { grants: grants(RELAY_ROLE, ['UPDATE']) }, ['spa_relay-UPDATE']],
      [
        'spa_platform SELECT',
        { grants: grants(PLATFORM_ROLE, ['SELECT']) },
        ['spa_platform-SELECT'],
      ],
      ['PUBLIC SELECT', { publicPrivileges: ['SELECT'] }, ['PUBLIC-SELECT']],
      ['any other role', { otherGrants: ['reporting-SELECT'] }, ['reporting-SELECT']],
    ])('an exempt table with any privilege (%s) is a problem', (_name, over, expected) => {
      const snapshot = safeSnapshot([{ ...domains, ...over }]);
      expect(validateCatalog(snapshot, { lists: { exempt } })).toEqual(
        expected.map((e) => `exempt-table-privilege-${e}: public.tenant_domains`),
      );
      // Without the exemption the RLS rules apply instead (and still fail).
      expect(validateCatalog(snapshot)).toContain('rls-disabled: public.tenant_domains');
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
        rows: [globalRel({ name: 'settings', app: ['SELECT'] })],
        expected: ['stale-exemption: crm.settings'],
      },
      {
        name: 'exemption: the table has ENABLE + FORCE RLS (unneeded)',
        lists: { exempt },
        rows: [{ ...domains, rls: true, force: true }],
        expected: ['unneeded-exemption: public.tenant_domains'],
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
        name: 'global: no runtime role can access it (unused)',
        lists: { globals: { 'crm.settings': 'x' } },
        rows: [globalRel({ name: 'settings', app: [] })],
        expected: ['unused-global-table: crm.settings'],
      },
      {
        name: 'SECURITY DEFINER function not listed',
        lists: {},
        definerFunctions: [definer()],
        expected: [`unlisted-security-definer: ${fn}`],
      },
      {
        name: 'SECURITY DEFINER function executable by spa_relay only, not listed',
        lists: {},
        definerFunctions: [definer({ executableBy: [RELAY_ROLE] })],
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
        rows: [notes],
        definerFunctions: [definer(trigger)],
        expected: [`unlisted-security-definer: ${fn}`],
      },
      {
        name: 'definer function listed but neither executable nor fired by a reachable trigger',
        lists: { definers: { [fn]: 'host routing' } },
        definerFunctions: [definer({ executableBy: [] })],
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
          'unneeded-exemption: public.tenants',
          // Listed (even malformed), so its privileges are checked as an exempt table's.
          ...CRUD.map((p) => `exempt-table-privilege-spa_app-${p}: public.tenants`),
        ],
      },
    ])('reports $name', ({ lists, rows = [], definerFunctions = [], expected }) => {
      expect(validateCatalog({ ...safeSnapshot(rows), definerFunctions }, { lists })).toEqual(
        sorted(expected),
      );
    });

    describe('trigger reachability', () => {
      // crm.notes_p1 is a partition of crm.notes; crm.items references crm.notes_p1 ON DELETE
      // CASCADE and carries the definer trigger; only `writable` is granted to spa_app.
      const reach = (writable: string, edges: Partial<CatalogSnapshot>) =>
        validateCatalog({
          ...safeSnapshot(
            ['notes', 'notes_p1', 'items'].map((name) =>
              newRel({ name, app: name === writable ? CRUD : [] }),
            ),
          ),
          definerFunctions: [definer({ executableBy: [], triggerOn: ['crm.items'] })],
          ...edges,
        });
      const partitions = [{ parent: 'crm.notes', child: 'crm.notes_p1' }];
      const cascades = [{ referenced: 'crm.notes_p1', referencing: 'crm.items' }];

      it.each<[string, string, Partial<CatalogSnapshot>]>([
        ['through partition routing, then a cascade', 'notes', { partitions, cascades }],
        [
          'from a partition up to its parent',
          'notes_p1',
          {
            partitions,
            cascades: [],
            definerFunctions: [definer({ executableBy: [], triggerOn: ['crm.notes'] })],
          },
        ],
        [
          'through a cascade cycle',
          'notes',
          {
            cascades: [
              { referenced: 'crm.notes', referencing: 'crm.notes_p1' },
              { referenced: 'crm.notes_p1', referencing: 'crm.notes' },
              { referenced: 'crm.notes_p1', referencing: 'crm.items' },
            ],
          },
        ],
      ])('reaches the trigger %s', (_name, writable, edges) => {
        expect(reach(writable, edges)).toEqual([`unlisted-security-definer: ${fn}`]);
      });

      it('does not reach it without an edge from a writable relation', () => {
        expect(reach('notes', { partitions })).toEqual([]);
        expect(reach('none', { partitions, cascades })).toEqual([]);
      });
    });

    it('a listed SECURITY DEFINER function owned by an ordinary role passes', () => {
      const snapshot = { ...safeSnapshot(), definerFunctions: [definer()] };
      expect(validateCatalog(snapshot, { lists: { definers: { [fn]: 'host routing' } } })).toEqual(
        [],
      );
    });

    it('a SECURITY DEFINER function no runtime role can call nor fire is out of scope', () => {
      const unreachable = definer({ executableBy: [], ownerElevated: true });
      expect(validateCatalog({ ...safeSnapshot(), definerFunctions: [unreachable] })).toEqual([]);
    });

    it('the shipped lists are well-formed', () => {
      expect(listProblems(SHIPPED)).toEqual([]);
    });

    describe('policy exceptions', () => {
      const open = tenantPolicy({
        name: 'relay_read',
        cmd: 'r',
        appliesTo: [RELAY_ROLE],
        using: '(published_at IS NULL)',
        check: null,
      });
      const outbox = newRel({ policies: [tenantPolicy(), open], relay: ['SELECT'] });
      const policies = { 'crm.customers.relay_read': 'outbox relay' };

      it('a reviewed non-tenant policy passes and covers its command for its role', () => {
        expect(validateCatalog(safeSnapshot([outbox]), { lists: { policies } })).toEqual([]);
        expect(validateCatalog(safeSnapshot([outbox]))).toEqual([
          'non-tenant-permissive-policy: crm.customers.relay_read',
        ]);
      });

      it('an entry whose policy is gone, or malformed, is reported', () => {
        expect(validateCatalog(safeSnapshot(), { lists: { policies } })).toEqual([
          'stale-policy-exception: crm.customers.relay_read',
        ]);
        expect(
          validateCatalog(safeSnapshot([outbox]), {
            lists: { policies: { ...policies, 'crm.relay_read': ' ' } },
          }),
        ).toEqual([
          'bad-policy-exception: crm.relay_read',
          'stale-policy-exception: crm.relay_read',
        ]);
      });
    });
  });

  it.each([
    {
      name: 'spa_app missing',
      patch: { roles: [role(RELAY_ROLE)] },
      expected: ['role-missing: spa_app'],
    },
    {
      name: 'spa_relay missing',
      patch: { roles: [role(APP_ROLE)] },
      expected: ['role-missing: spa_relay'],
    },
    {
      name: 'spa_platform missing (required since S1-03b)',
      patch: { roles: [role(APP_ROLE), role(RELAY_ROLE)] },
      noPlatform: true,
      expected: ['role-missing: spa_platform'],
    },
    {
      name: 'spa_gateway missing (required since S2-07a)',
      patch: { roles: [role(APP_ROLE), role(RELAY_ROLE)] },
      noGateway: true,
      expected: ['role-missing: spa_gateway'],
    },
    ...ROLE_FLAGS.map((flag) => ({
      name: `spa_gateway attribute ${flag}`,
      patch: { roles: [role(APP_ROLE), role(RELAY_ROLE), role(GATEWAY_ROLE, { [flag]: true })] },
      expected: [`role-${flag.toLowerCase()}: spa_gateway`],
    })),
    {
      name: 'spa_gateway owns objects',
      patch: {
        roles: [
          role(APP_ROLE),
          role(RELAY_ROLE),
          role(GATEWAY_ROLE, { owned: ['table crm.customers'] }),
        ],
      },
      expected: ['owns-spa_gateway: table crm.customers'],
    },
    ...ROLE_FLAGS.map((flag) => ({
      name: `own attribute ${flag}`,
      patch: { roles: [role(APP_ROLE, { [flag]: true }), role(RELAY_ROLE)] },
      expected: [`role-${flag.toLowerCase()}: spa_app`],
    })),
    {
      name: 'spa_relay member of an ordinary role (any INHERIT/SET option)',
      patch: { roles: [role(APP_ROLE), role(RELAY_ROLE, { memberOf: [role('ops')] })] },
      expected: ['role-membership-spa_relay: ops'],
    },
    {
      name: 'member of a predefined role',
      patch: {
        roles: [role(APP_ROLE, { memberOf: [role('pg_write_all_data')] }), role(RELAY_ROLE)],
      },
      expected: [
        'role-membership-spa_app: pg_write_all_data',
        'role-member-of-predefined-spa_app: pg_write_all_data',
      ],
    },
    ...ROLE_FLAGS.map((flag) => ({
      name: `member of a role with ${flag}`,
      patch: {
        roles: [role(APP_ROLE, { memberOf: [role('ops', { [flag]: true })] }), role(RELAY_ROLE)],
      },
      expected: ['role-membership-spa_app: ops', `role-${flag.toLowerCase()}: ops`],
    })),
    {
      name: 'member of an owner role',
      patch: {
        roles: [
          role(APP_ROLE, { ownedByMemberships: ['relation tenants (owner spa_migrator)'] }),
          role(RELAY_ROLE),
        ],
      },
      expected: ['member-of-owner-spa_app: relation tenants (owner spa_migrator)'],
    },
    {
      name: 'owns objects',
      patch: {
        roles: [role(APP_ROLE), role(RELAY_ROLE, { owned: ['table crm.customers', 'schema crm'] })],
      },
      expected: ['owns-spa_relay: schema crm', 'owns-spa_relay: table crm.customers'],
    },
    {
      name: 'CREATE on a schema',
      patch: { roles: [role(APP_ROLE, { createSchemas: ['crm'] }), role(RELAY_ROLE)] },
      expected: ['create-schema-spa_app: crm'],
    },
    {
      name: 'CREATE and TEMPORARY on the database',
      patch: {
        roles: [role(APP_ROLE, { databasePrivileges: ['CREATE', 'TEMPORARY'] }), role(RELAY_ROLE)],
      },
      expected: [
        'database-privilege-spa_app-CREATE: current',
        'database-privilege-spa_app-TEMPORARY: current',
      ],
    },
    {
      name: 'spa_platform present with an elevated attribute',
      patch: {
        roles: [role(APP_ROLE), role(RELAY_ROLE), role(PLATFORM_ROLE, { bypassRls: true })],
      },
      expected: ['role-bypassrls: spa_platform'],
    },
  ])('fails on runtime roles: $name', ({ patch, expected, ...c }) => {
    // Required roles unrelated to each failure stay clean; explicit missing-role cases stay absent.
    const roles = [...patch.roles];
    for (const [name, omitted] of [
      [PLATFORM_ROLE, 'noPlatform' in c],
      [GATEWAY_ROLE, 'noGateway' in c],
    ] as const) {
      if (!omitted && !roles.some((r) => r.name === name)) roles.push(role(name));
    }
    expect(validateCatalog({ ...safeSnapshot(), ...patch, roles })).toEqual(sorted(expected));
  });

  it('the connection identity is checked only when asked, separately from the roles checked', () => {
    const snapshot = { ...safeSnapshot(), currentUser: 'spa_migrator' };
    expect(validateCatalog(snapshot)).toEqual([]);
    expect(validateCatalog(snapshot, { connectedAs: APP_ROLE })).toEqual([
      'not-connected-as-spa_app: spa_migrator',
    ]);
  });
});
