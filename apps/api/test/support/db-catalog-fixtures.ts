// Rollback-only catalog fixtures: each one creates a real violation (or a valid control object)
// inside a transaction, reads the catalog on that same connection with CATALOG_SQL, and rolls back.
// The pure validator then checks the snapshots. Plain Node (type stripping), no Vitest, no driver
// and no credentials: this script only writes SQL and reads psql's output, so privileged
// connections stay where `make test-sql` already runs them.
//
//   node db-catalog-fixtures.ts sql <owner|superuser>    the psql script (stdout)
//   node db-catalog-fixtures.ts check <owner|superuser>  validates psql -At output (stdin)
//
// owner fixtures run as spa_migrator in the migrate service; superuser ones (role and database
// settings, function SET clauses, foreign tables, memberships, roles) through psql inside the
// postgres container. Before each change the snapshot must be clean (baseline control); after it,
// the validator must report exactly `expected` (or at least it, with `contains`).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CATALOG_SQL, parseSnapshot } from './db-catalog.ts';
import { validateCatalog } from './db-catalog-validator.ts';
import {
  APP_ROLE,
  PRIVILEGE_CONTRACT,
  SHIPPED,
  SHIPPED_OPTIONS,
  type PrivilegeContract,
  type TableContract,
} from './db-safety-contract.ts';

type Group = 'owner' | 'superuser';
interface Fixture {
  name: string;
  group: Group;
  sql: string;
  /** Exact problems after the change; a function gets the runtime roles present. */
  expected: string[] | ((roles: readonly string[]) => string[]);
  contains?: boolean;
  lists?: Partial<typeof SHIPPED>;
  /** Extra allowed privileges, merged into PRIVILEGE_CONTRACT. */
  allow?: Record<string, Record<string, TableContract>>;
  sequences?: Record<string, string[]>;
}

const TENANT = `tenant_id = current_setting('app.tenant_id')::uuid`;
const UUID = `'00000000-0000-7000-8000-000000000001'`;
const rls = (table: string) =>
  `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`;
/** A table with tenant_id and the full tenant protection, unless overridden. */
const tenantTable = (table: string, columns = 'tenant_id uuid NOT NULL', policy = true) =>
  `CREATE TABLE ${table} (id uuid PRIMARY KEY, ${columns}); ${rls(table)}` +
  (policy
    ? ` CREATE POLICY tenant_isolation ON ${table} USING (${TENANT}) WITH CHECK (${TENANT});`
    : '');
const definerTrigger = (table: string, when: string) =>
  `CREATE FUNCTION public.s1fx_trg() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
     SET search_path = pg_catalog AS $f$ BEGIN RETURN NULL; END $f$;
   REVOKE ALL ON FUNCTION public.s1fx_trg() FROM PUBLIC;
   CREATE TRIGGER s1fx_trg ${when} ON ${table} FOR EACH ROW EXECUTE FUNCTION public.s1fx_trg();`;
const partitioned = `CREATE TABLE public.s1fx_p (tenant_id uuid NOT NULL, k int NOT NULL) PARTITION BY LIST (k);
  CREATE TABLE public.s1fx_p1 PARTITION OF public.s1fx_p FOR VALUES IN (1);
  ${rls('public.s1fx_p')} ${rls('public.s1fx_p1')}
  CREATE POLICY tenant_isolation ON public.s1fx_p USING (${TENANT}) WITH CHECK (${TENANT});
  CREATE POLICY tenant_isolation ON public.s1fx_p1 USING (${TENANT}) WITH CHECK (${TENANT});
  ${definerTrigger('public.s1fx_p1', 'BEFORE INSERT')}`;
const cascade = `${tenantTable('public.s1fx_parent')}
  ${tenantTable('public.s1fx_child', 'tenant_id uuid NOT NULL, parent_id uuid REFERENCES public.s1fx_parent (id) ON DELETE CASCADE')}
  ${definerTrigger('public.s1fx_child', 'AFTER DELETE')}
  GRANT SELECT, DELETE ON public.s1fx_parent TO spa_app;`;
const inCurrentDatabase = (statement: string) =>
  `DO $d$ BEGIN EXECUTE format(${statement}, current_database()); END $d$;`;
const viaPublic = (roles: readonly string[]) =>
  roles.filter((r) => r !== APP_ROLE).map((r) => `privilege-${r}-SELECT: public.tenant_index_keys`);
const sequenceViaPublic = (roles: readonly string[]) => [
  'sequence-privilege-PUBLIC-SELECT: public.s1fx_seq',
  ...roles.map((r) => `sequence-privilege-${r}-SELECT: public.s1fx_seq`),
];
const foreignServer = `CREATE FOREIGN DATA WRAPPER s1fx_fdw; CREATE SERVER s1fx_srv FOREIGN DATA WRAPPER s1fx_fdw;`;

const owner = (f: Omit<Fixture, 'group'>): Fixture => ({ ...f, group: 'owner' });
const superuser = (f: Omit<Fixture, 'group'>): Fixture => ({ ...f, group: 'superuser' });

export const FIXTURES: readonly Fixture[] = [
  owner({
    name: 'spa_gateway gaining INSERT on tenant_encryption_keys',
    sql: 'GRANT INSERT ON public.tenant_encryption_keys TO spa_gateway;',
    expected: ['privilege-spa_gateway-INSERT: public.tenant_encryption_keys'],
  }),
  owner({
    name: 'spa_gateway gaining INSERT on tenant_index_keys',
    sql: 'GRANT INSERT ON public.tenant_index_keys TO spa_gateway;',
    expected: ['privilege-spa_gateway-INSERT: public.tenant_index_keys'],
  }),
  owner({
    name: 'spa_gateway gaining SELECT on messages',
    sql: 'GRANT SELECT ON public.messages TO spa_gateway;',
    expected: ['privilege-spa_gateway-SELECT: public.messages'],
  }),
  // Tenant tables (existing rules, then tenant_id type and explicit policies).
  owner({ name: 'valid tenant table (control)', sql: tenantTable('public.s1fx_t'), expected: [] }),
  owner({
    name: 'tenant table without RLS or policy',
    sql: 'CREATE TABLE public.s1fx_t (tenant_id uuid NOT NULL);',
    expected: [
      'no-policy: public.s1fx_t',
      'rls-disabled: public.s1fx_t',
      'rls-not-forced: public.s1fx_t',
    ],
  }),
  owner({
    name: 'tenant_id of type text',
    sql:
      tenantTable('public.s1fx_t', 'tenant_id text NOT NULL', false) +
      ` CREATE POLICY tenant_isolation ON public.s1fx_t USING (tenant_id = current_setting('app.tenant_id')) WITH CHECK (tenant_id = current_setting('app.tenant_id'));`,
    expected: [
      'non-tenant-permissive-policy: public.s1fx_t.tenant_isolation',
      'tenant-id-not-uuid: public.s1fx_t',
    ],
  }),
  owner({
    name: 'nullable tenant_id',
    sql: tenantTable('public.s1fx_t', 'tenant_id uuid'),
    expected: ['tenant-id-nullable: public.s1fx_t'],
  }),
  owner({
    name: 'nullable tenant_id on an RLS-exempt table',
    sql: 'CREATE TABLE public.s1fx_t (tenant_id uuid);',
    lists: { exempt: { ...SHIPPED.exempt, 'public.s1fx_t': 'fixture' } },
    expected: ['tenant-id-nullable: public.s1fx_t'],
  }),
  owner({
    name: 'ALL policy without WITH CHECK',
    sql:
      tenantTable('public.s1fx_t', undefined, false) +
      ` CREATE POLICY tenant_isolation ON public.s1fx_t USING (${TENANT});`,
    expected: ['policy-not-explicit: public.s1fx_t.tenant_isolation'],
  }),
  owner({
    name: 'UPDATE policy without WITH CHECK',
    sql:
      tenantTable('public.s1fx_t', undefined, false) +
      ` CREATE POLICY s ON public.s1fx_t FOR SELECT USING (${TENANT});
        CREATE POLICY i ON public.s1fx_t FOR INSERT WITH CHECK (${TENANT});
        CREATE POLICY u ON public.s1fx_t FOR UPDATE USING (${TENANT});
        CREATE POLICY d ON public.s1fx_t FOR DELETE USING (${TENANT});`,
    expected: ['policy-not-explicit: public.s1fx_t.u'],
  }),
  owner({
    name: 'non-tenant policy for spa_relay on a tenant table',
    sql: `${tenantTable('public.s1fx_t')} CREATE POLICY relay_open ON public.s1fx_t FOR SELECT TO spa_relay USING (true);`,
    expected: ['non-tenant-permissive-policy: public.s1fx_t.relay_open'],
  }),
  owner({
    name: 'reviewed non-tenant policy for spa_relay (control)',
    sql: `${tenantTable('public.s1fx_t')} CREATE POLICY relay_open ON public.s1fx_t FOR SELECT TO spa_relay USING (true);
      GRANT SELECT ON public.s1fx_t TO spa_relay;`,
    lists: { policies: { ...SHIPPED.policies, 'public.s1fx_t.relay_open': 'fixture' } },
    allow: { spa_relay: { 'public.s1fx_t': { table: ['SELECT'] } } },
    expected: [],
  }),
  owner({
    name: 'spa_relay privilege on a tenant table without a policy for it',
    sql: `${tenantTable('public.s1fx_t', undefined, false)}
      CREATE POLICY tenant_isolation ON public.s1fx_t TO spa_app USING (${TENANT}) WITH CHECK (${TENANT});
      GRANT SELECT ON public.s1fx_t TO spa_relay;`,
    allow: { spa_relay: { 'public.s1fx_t': { table: ['SELECT'] } } },
    expected: ['no-tenant-policy-spa_relay-SELECT: public.s1fx_t'],
  }),
  owner({
    name: 'app.tenant_id set in the session (any source of a default)',
    sql: `SET app.tenant_id = ${UUID};`,
    expected: ['tenant-setting: current session'],
  }),
  owner({
    name: 'explicit per-command policies (control)',
    sql:
      tenantTable('public.s1fx_t', undefined, false) +
      ` CREATE POLICY s ON public.s1fx_t FOR SELECT USING (${TENANT});
        CREATE POLICY i ON public.s1fx_t FOR INSERT WITH CHECK (${TENANT});
        CREATE POLICY u ON public.s1fx_t FOR UPDATE USING (${TENANT}) WITH CHECK (${TENANT});
        CREATE POLICY d ON public.s1fx_t FOR DELETE USING (${TENANT});`,
    expected: [],
  }),
  // SECURITY DEFINER triggers reached indirectly.
  owner({
    name: 'definer trigger on a partition, reached by inserting into the parent',
    sql: `${partitioned} GRANT INSERT ON public.s1fx_p TO spa_app;`,
    allow: { spa_app: { 'public.s1fx_p': { table: ['INSERT'] } } },
    expected: ['unlisted-security-definer: public.s1fx_trg()'],
  }),
  owner({
    name: 'definer trigger on a partition nobody writes (control)',
    sql: partitioned,
    expected: [],
  }),
  owner({
    name: 'definer trigger reached through ON DELETE CASCADE',
    sql: cascade,
    allow: { spa_app: { 'public.s1fx_parent': { table: ['SELECT', 'DELETE'] } } },
    expected: ['unlisted-security-definer: public.s1fx_trg()'],
  }),
  owner({
    name: 'listed definer trigger reached through ON DELETE CASCADE (control)',
    sql: cascade,
    allow: { spa_app: { 'public.s1fx_parent': { table: ['SELECT', 'DELETE'] } } },
    lists: { definers: { ...SHIPPED.definers, 'public.s1fx_trg()': 'fixture' } },
    expected: [],
  }),
  // Sequences and default privileges.
  owner({
    name: 'sequence USAGE for spa_app',
    sql: 'CREATE SEQUENCE public.s1fx_seq; GRANT USAGE ON SEQUENCE public.s1fx_seq TO spa_app;',
    expected: ['sequence-privilege-spa_app-USAGE: public.s1fx_seq'],
  }),
  owner({
    name: 'sequence SELECT for PUBLIC',
    sql: 'CREATE SEQUENCE public.s1fx_seq; GRANT SELECT ON SEQUENCE public.s1fx_seq TO PUBLIC;',
    expected: sequenceViaPublic,
  }),
  owner({
    name: 'listed sequence privilege revoked',
    sql: 'CREATE SEQUENCE public.s1fx_seq;',
    sequences: { 'public.s1fx_seq': ['spa_app-USAGE'] },
    expected: ['missing-sequence-privilege-spa_app-USAGE: public.s1fx_seq'],
  }),
  owner({
    name: 'listed sequence privilege (control)',
    sql: 'CREATE SEQUENCE public.s1fx_seq; GRANT USAGE ON SEQUENCE public.s1fx_seq TO spa_app;',
    sequences: { 'public.s1fx_seq': ['spa_app-USAGE'] },
    expected: [],
  }),
  owner({
    name: 'default privileges granting tables to spa_app',
    sql: 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO spa_app;',
    expected: ['default-acl: spa_migrator public r spa_app-SELECT'],
  }),
  owner({
    name: 'default privileges granting sequences to PUBLIC',
    sql: 'ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO PUBLIC;',
    expected: ['default-acl: spa_migrator * S PUBLIC-USAGE'],
  }),
  // The runtime role privilege contract.
  owner({
    name: 'table-wide UPDATE where only a column is allowed',
    sql: 'GRANT UPDATE ON public.outbox_events TO spa_relay;',
    expected: ['privilege-spa_relay-UPDATE: public.outbox_events'],
  }),
  owner({
    name: 'column grant outside the contract',
    sql: 'GRANT UPDATE (payload) ON public.outbox_events TO spa_relay;',
    expected: ['column-privilege-spa_relay-UPDATE: public.outbox_events.payload'],
  }),
  owner({
    name: 'unlisted DELETE for spa_relay',
    sql: 'GRANT DELETE ON public.outbox_events TO spa_relay;',
    // No policy lets spa_relay delete: RLS would still deny it, but the grant is reported twice.
    expected: [
      'no-tenant-policy-spa_relay-DELETE: public.outbox_events',
      'privilege-spa_relay-DELETE: public.outbox_events',
    ],
  }),
  owner({
    name: 'privilege received through PUBLIC',
    sql: 'GRANT SELECT ON public.tenant_index_keys TO PUBLIC;',
    expected: viaPublic,
  }),
  owner({
    name: 'spa_app regaining tenant creation and deletion (revoked by 0009)',
    sql: 'GRANT INSERT, DELETE ON public.tenants TO spa_app;',
    expected: [
      'privilege-spa_app-DELETE: public.tenants',
      'privilege-spa_app-INSERT: public.tenants',
    ],
  }),
  owner({
    name: 'spa_platform regaining tenant creation (revoked by 0027)',
    sql: 'GRANT INSERT ON public.tenants TO spa_platform;',
    // Beyond the privilege itself, 0029 dropped the INSERT policy for spa_platform, so the grant is
    // also a write with no policy that covers it.
    expected: [
      'no-tenant-policy-spa_platform-INSERT: public.tenants',
      'privilege-spa_platform-INSERT: public.tenants',
    ],
  }),
  owner({
    name: 'spa_platform regaining UPDATE of subscriptions and tenants status (revoked by 0029)',
    sql: 'GRANT UPDATE (plan_id) ON public.subscriptions TO spa_platform; GRANT UPDATE (status) ON public.tenants TO spa_platform;',
    expected: [
      'column-privilege-spa_platform-UPDATE: public.subscriptions.plan_id',
      'column-privilege-spa_platform-UPDATE: public.tenants.status',
      'no-tenant-policy-spa_platform-UPDATE: public.subscriptions',
      'no-tenant-policy-spa_platform-UPDATE: public.tenants',
    ],
  }),
  owner({
    name: 'grant option',
    sql: 'GRANT SELECT ON public.tenants TO spa_app WITH GRANT OPTION;',
    expected: ['grant-option-spa_app-SELECT: public.tenants'],
  }),
  owner({
    name: 'TRUNCATE for spa_app',
    sql: 'GRANT TRUNCATE ON public.branches TO spa_app;',
    expected: [
      'forbidden-privilege-spa_app-TRUNCATE: public.branches',
      'privilege-spa_app-TRUNCATE: public.branches',
    ],
  }),
  owner({
    name: 'listed column privilege revoked',
    sql: 'REVOKE INSERT (payload) ON public.outbox_events FROM spa_app;',
    expected: ['missing-column-privilege-spa_app-INSERT: public.outbox_events.payload'],
  }),
  // Allowlist entries that are no longer needed.
  owner({
    name: 'exemption made unnecessary by ENABLE + FORCE RLS',
    sql: rls('public.tenant_domains'),
    expected: ['unneeded-exemption: public.tenant_domains'],
  }),
  owner({
    name: 'global table no runtime role can access',
    sql: 'CREATE TABLE public.s1fx_g (id int);',
    lists: { globals: { ...SHIPPED.globals, 'public.s1fx_g': 'fixture' } },
    expected: ['unused-global-table: public.s1fx_g'],
  }),
  owner({
    name: 'listed global table spa_app reads (control)',
    sql: 'CREATE TABLE public.s1fx_g (id int); GRANT SELECT ON public.s1fx_g TO spa_app;',
    lists: { globals: { ...SHIPPED.globals, 'public.s1fx_g': 'fixture' } },
    allow: { spa_app: { 'public.s1fx_g': { table: ['SELECT'] } } },
    expected: [],
  }),
  owner({
    name: 'unlisted global table spa_app reads',
    sql: 'CREATE TABLE public.s1fx_g (id int); GRANT SELECT ON public.s1fx_g TO spa_app;',
    expected: ['privilege-spa_app-SELECT: public.s1fx_g', 'unlisted-global: public.s1fx_g'],
  }),

  // Superuser only: settings, SET clauses on app.tenant_id, foreign tables, roles.
  superuser({
    name: 'database-wide app.tenant_id default',
    sql: inCurrentDatabase(`'ALTER DATABASE %I SET app.tenant_id = ${UUID.replaceAll("'", "''")}'`),
    expected: ['tenant-setting: all roles in current database'],
  }),
  superuser({
    name: 'role-wide app.tenant_id default',
    sql: `ALTER ROLE spa_app SET app.tenant_id = ${UUID};`,
    expected: ['tenant-setting: role spa_app'],
  }),
  superuser({
    name: 'role default in the current database',
    sql: inCurrentDatabase(
      `'ALTER ROLE spa_relay IN DATABASE %I SET app.tenant_id = ${UUID.replaceAll("'", "''")}'`,
    ),
    expected: ['tenant-setting: role spa_relay in current database'],
  }),
  superuser({
    name: 'default for all roles',
    sql: `ALTER ROLE ALL SET app.tenant_id = ${UUID};`,
    expected: ['tenant-setting: all roles'],
  }),
  superuser({
    name: 'role default with a differently cased name',
    sql: `ALTER ROLE spa_app SET "App.Tenant_Id" = ${UUID};`,
    expected: ['tenant-setting: role spa_app'],
  }),
  superuser({
    name: 'unrelated role default (control)',
    sql: `ALTER ROLE spa_app SET statement_timeout = '5s';`,
    expected: [],
  }),
  superuser({
    name: 'invoker function setting app.tenant_id',
    sql: `CREATE FUNCTION public.s1fx_f() RETURNS int LANGUAGE sql SET app.tenant_id = ${UUID} AS 'SELECT 1';`,
    expected: ['function-tenant-setting: public.s1fx_f()'],
  }),
  superuser({
    name: 'definer function setting app.tenant_id, not executable',
    sql: `CREATE FUNCTION public.s1fx_f() RETURNS int LANGUAGE sql SECURITY DEFINER SET app.tenant_id = ${UUID} AS 'SELECT 1';
          REVOKE ALL ON FUNCTION public.s1fx_f() FROM PUBLIC;`,
    expected: ['function-tenant-setting: public.s1fx_f()'],
  }),
  superuser({
    name: 'function with a search_path SET clause (control)',
    sql: `CREATE FUNCTION public.s1fx_f() RETURNS int LANGUAGE sql SET search_path = pg_catalog AS 'SELECT 1';`,
    expected: [],
  }),
  superuser({
    name: 'foreign table with tenant_id, even when listed as exempt',
    sql: `${foreignServer} CREATE FOREIGN TABLE public.s1fx_ft (tenant_id uuid NOT NULL) SERVER s1fx_srv;`,
    lists: { exempt: { ...SHIPPED.exempt, 'public.s1fx_ft': 'fixture' } },
    expected: ['foreign-table-with-tenant-id: public.s1fx_ft'],
  }),
  superuser({
    name: 'foreign table without tenant_id (control)',
    sql: `${foreignServer} CREATE FOREIGN TABLE public.s1fx_ft (id int) SERVER s1fx_srv;`,
    expected: [],
  }),
  superuser({
    name: 'privilege received through a membership',
    sql: `CREATE ROLE s1fx_ops NOLOGIN; GRANT DELETE ON public.outbox_events TO s1fx_ops;
          GRANT s1fx_ops TO spa_relay;`,
    expected: [
      'no-tenant-policy-spa_relay-DELETE: public.outbox_events',
      'privilege-spa_relay-DELETE: public.outbox_events',
      'role-membership-spa_relay: s1fx_ops',
    ],
  }),
  superuser({
    name: 'membership of a predefined role',
    sql: 'GRANT pg_read_all_data TO spa_app;',
    contains: true,
    expected: [
      'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
      'role-member-of-predefined-spa_app: pg_read_all_data',
      'role-membership-spa_app: pg_read_all_data',
    ],
  }),
  superuser({
    name: 'spa_platform re-granted exactly its contract (control)',
    sql: `REVOKE ALL ON public.tenant_domains FROM spa_platform;
          GRANT SELECT ON public.tenant_domains TO spa_platform;`,
    expected: [],
  }),
  superuser({
    name: 'spa_platform missing a contract privilege',
    sql: 'REVOKE SELECT ON public.tenant_domains FROM spa_platform;',
    expected: ['missing-privilege-spa_platform-SELECT: public.tenant_domains'],
  }),
  superuser({
    name: 'spa_platform regaining direct writes on the routing table (revoked by 0030)',
    sql: 'GRANT INSERT, DELETE ON public.tenant_domains TO spa_platform;',
    expected: [
      'exempt-table-privilege-spa_platform-DELETE: public.tenant_domains',
      'exempt-table-privilege-spa_platform-INSERT: public.tenant_domains',
      'privilege-spa_platform-DELETE: public.tenant_domains',
      'privilege-spa_platform-INSERT: public.tenant_domains',
    ],
  }),
  superuser({
    name: 'spa_app listed in the contract and granted on the RLS-exempt tenant_domains',
    sql: 'GRANT SELECT ON public.tenant_domains TO spa_app;',
    allow: { [APP_ROLE]: { 'public.tenant_domains': { table: ['SELECT'] } } },
    expected: [
      'bad-contract-exempt-spa_app: public.tenant_domains',
      'exempt-table-privilege-spa_app-SELECT: public.tenant_domains',
    ],
  }),
  superuser({
    name: 'privilege received through PUBLIC, with spa_platform present',
    sql: 'GRANT SELECT ON public.tenant_index_keys TO PUBLIC;',
    // The marker makes the fixture fail if spa_platform did not end up present.
    expected: (roles) => [...viaPublic(roles), ...(roles.includes('spa_platform') ? [] : ['?'])],
  }),
  superuser({
    name: 'sequence SELECT for PUBLIC, with spa_platform present',
    sql: 'CREATE SEQUENCE public.s1fx_seq; GRANT SELECT ON SEQUENCE public.s1fx_seq TO PUBLIC;',
    expected: sequenceViaPublic,
  }),
  superuser({
    name: 'spa_platform with an unlisted privilege',
    sql: 'GRANT SELECT ON public.tenants TO spa_platform;',
    expected: ['privilege-spa_platform-SELECT: public.tenants'],
  }),
];

const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
const snapshotLine = (name: string, phase: string) =>
  `SELECT jsonb_build_object('fixture', ${literal(name)}, 'phase', '${phase}',
     'snapshot', (SELECT snapshot FROM (${CATALOG_SQL}) s))::text;`;

/** The psql script of a group: one transaction per fixture, always rolled back. */
export function fixtureScript(group: Group): string {
  return FIXTURES.filter((f) => f.group === group)
    .map((f) =>
      [
        'BEGIN;',
        snapshotLine(f.name, 'before'),
        f.sql,
        snapshotLine(f.name, 'after'),
        'ROLLBACK;',
      ].join('\n'),
    )
    .join('\n');
}

function mergeContract(allow: Fixture['allow'] = {}): PrivilegeContract {
  const merged: Record<string, Record<string, TableContract>> = {};
  for (const role of new Set([...Object.keys(PRIVILEGE_CONTRACT), ...Object.keys(allow)])) {
    merged[role] = { ...PRIVILEGE_CONTRACT[role], ...allow[role] };
  }
  return merged;
}

/** Problems per fixture of `group` from psql -At output; empty when every fixture holds. */
export function checkOutput(group: Group, output: string): string[] {
  const snapshots = new Map<string, unknown>();
  for (const line of output.split('\n').filter((l) => l.startsWith('{'))) {
    const row = JSON.parse(line) as { fixture: string; phase: string; snapshot: unknown };
    snapshots.set(`${row.fixture}\n${row.phase}`, row.snapshot);
  }
  return FIXTURES.filter((f) => f.group === group).flatMap((f) => {
    const before = snapshots.get(`${f.name}\nbefore`);
    const after = snapshots.get(`${f.name}\nafter`);
    if (before === undefined || after === undefined)
      return [`${f.name}: no snapshot (psql failed?)`];
    const baseline = validateCatalog(parseSnapshot(before), SHIPPED_OPTIONS);
    if (baseline.length > 0) return [`${f.name}: baseline not clean: ${baseline.join(', ')}`];
    const snapshot = parseSnapshot(after);
    const got = validateCatalog(snapshot, {
      lists: { ...SHIPPED_OPTIONS.lists, ...f.lists },
      contract: mergeContract(f.allow),
      sequences: { ...SHIPPED_OPTIONS.sequences, ...f.sequences },
    });
    const roles = snapshot.roles.map((r) => r.name);
    const want = [...(typeof f.expected === 'function' ? f.expected(roles) : f.expected)].sort();
    const ok = f.contains
      ? want.every((p) => got.includes(p))
      : JSON.stringify(got) === JSON.stringify(want);
    return ok ? [] : [`${f.name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`];
  });
}

function main(argv: string[]): number {
  const [mode, group] = argv;
  if ((mode !== 'sql' && mode !== 'check') || (group !== 'owner' && group !== 'superuser')) {
    console.error('usage: db-catalog-fixtures.ts <sql|check> <owner|superuser>');
    return 2;
  }
  if (mode === 'sql') {
    console.log(fixtureScript(group));
    return 0;
  }
  const failures = checkOutput(group, readFileSync(0, 'utf8'));
  const count = FIXTURES.filter((f) => f.group === group).length;
  for (const failure of failures) console.error(`catalog-fixtures ${group}: FAIL ${failure}`);
  console.log(`catalog-fixtures ${group}: ${count - failures.length}/${count} ok`);
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  process.exitCode = main(process.argv.slice(2));
