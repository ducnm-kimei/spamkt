// Migrations 0000 (tenants, branches), 0001 (tenant_encryption_keys), 0002 (tenant_index_keys) and
// 0003 (outbox_events, audit_logs) as seen by spa_app, the role the API runs as, against the Compose
// Postgres that `make test` migrates first. Only spa_app credentials (DB_*) are used: no superuser or
// migrator fallback. The fixture tenant row is created as spa_platform (test/support/tenant-fixture.ts),
// everything it owns through withTenant; catalog and bypass probes use the test-only short-lived
// connections of test/support/db.ts. The isolation suite is test/isolation.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7, version as uuidVersion } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import {
  loadAppDatabaseConfig,
  type RelayDatabaseConfig,
} from '../../src/platform/config/database.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  sqlState,
  type Query,
} from '../support/db.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { gate } from '../support/db-catalog-check.js';
import { readCatalog } from '../support/db-catalog.js';
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

// audit_logs is the partitioned parent; its partitions are covered by test/db/audit-storage.test.ts.
const TABLES = [
  'tenants',
  'branches',
  'tenant_encryption_keys',
  'tenant_index_keys',
  'outbox_events',
  'audit_logs',
] as const;

afterAll(closeDatabase);

it('0099: the migration catalog gate accepts the split grants and rejects extra contact access', async () => {
  const snapshot = await readCatalog((text) => onFreshConnection((q) => q(text)));
  expect(gate(JSON.stringify(snapshot))).toEqual({ code: 0, lines: ['catalog-gate: ok'] });
  const contacts = snapshot.relations.find(
    (r) => r.schema === 'public' && r.name === 'channel_contacts',
  );
  expect(contacts).toBeDefined();
  for (const [role, privilege, column] of [
    ['spa_app', 'INSERT', null],
    ['spa_app', 'DELETE', null],
    ['spa_gateway', 'SELECT', null],
    ['spa_gateway', 'DELETE', null],
    ['spa_gateway', 'SELECT', 'customer_id'],
    ['spa_gateway', 'UPDATE', 'customer_id'],
    ['spa_gateway', 'SELECT', 'excluded_by_user_id'],
    ['spa_gateway', 'UPDATE', 'excluded_by_user_id'],
    ['spa_gateway', 'UPDATE', 'excluded_at'],
    ['spa_platform', 'SELECT', null],
    ['spa_relay', 'SELECT', null],
  ] as const) {
    contacts!.grants.push({ role, privilege, column, grantable: false });
    const category = column === null ? 'privilege' : 'column-privilege';
    const subject = `public.channel_contacts${column === null ? '' : `.${column}`}`;
    expect(gate(JSON.stringify(snapshot))).toEqual({
      code: 1,
      lines: [`catalog-gate: ${category}-${role}-${privilege}: ${subject}`],
    });
    contacts!.grants.pop();
  }
});

it('0118: the migration catalog gate rejects extra channel_avatars access', async () => {
  const snapshot = await readCatalog((text) => onFreshConnection((q) => q(text)));
  expect(gate(JSON.stringify(snapshot))).toEqual({ code: 0, lines: ['catalog-gate: ok'] });
  const avatars = snapshot.relations.find(
    (r) => r.schema === 'public' && r.name === 'channel_avatars',
  );
  expect(avatars).toBeDefined();
  for (const [role, privilege, column] of [
    ['spa_app', 'INSERT', null],
    ['spa_app', 'DELETE', null],
    ['spa_app', 'UPDATE', null],
    ['spa_gateway', 'SELECT', null],
    ['spa_gateway', 'DELETE', null],
    ['spa_gateway', 'SELECT', 'storage_key'],
    ['spa_gateway', 'UPDATE', 'storage_key'],
    ['spa_gateway', 'UPDATE', 'status'],
    ['spa_platform', 'SELECT', null],
    ['spa_relay', 'SELECT', null],
  ] as const) {
    avatars!.grants.push({ role, privilege, column, grantable: false });
    const category = column === null ? 'privilege' : 'column-privilege';
    const subject = `public.channel_avatars${column === null ? '' : `.${column}`}`;
    expect(gate(JSON.stringify(snapshot))).toEqual({
      code: 1,
      lines: [`catalog-gate: ${category}-${role}-${privilege}: ${subject}`],
    });
    avatars!.grants.pop();
  }
});

// S15-07f, migration 0100 (ADR 0003 M19): customers.primary_branch_id, its FK and both indexes are
// gone. pg_catalog is readable by every role, so spa_app sees columns it holds no grant on (unlike
// information_schema.columns, which hides them).
it('0100: customers.primary_branch_id, its FK and indexes are dropped', async () => {
  await onFreshConnection(async (q) => {
    expect(
      await q(
        `SELECT c.relname AS tbl, a.attname AS col
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'customers'
            AND a.attname = 'primary_branch_id' AND NOT a.attisdropped`,
      ),
    ).toEqual([]);
    expect(
      await q(
        `SELECT conname FROM pg_catalog.pg_constraint
          WHERE conname = 'customers_primary_branch_fk'`,
      ),
    ).toEqual([]);
    expect(
      await q(
        `SELECT indexname FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public'
            AND indexname IN ('customers_primary_branch_idx', 'customers_branch_recent_idx')`,
      ),
    ).toEqual([]);
    // The scope-all list index stays.
    expect(
      await q(
        `SELECT indexname FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public' AND indexname = 'customers_recent_idx'`,
      ),
    ).toEqual([{ indexname: 'customers_recent_idx' }]);
  });
});

it('0100: spa_app, spa_platform and spa_gateway hold no privilege on any primary_branch_id column', async () => {
  await onFreshConnection(async (q) => {
    // Every relation of every schema, read from the ACLs (not filtered by the current role).
    expect(
      await q(
        `SELECT c.relname AS tbl, g.rolname AS grantee, x.privilege_type AS privilege
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
           JOIN pg_catalog.pg_roles g ON g.oid = x.grantee
          WHERE a.attname = 'primary_branch_id' AND NOT a.attisdropped
            AND g.rolname IN ('spa_app', 'spa_platform', 'spa_gateway')`,
      ),
    ).toEqual([]);
    expect(
      await q(
        `SELECT table_name FROM information_schema.column_privileges
          WHERE column_name = 'primary_branch_id'
            AND grantee IN ('spa_app', 'spa_platform', 'spa_gateway')`,
      ),
    ).toEqual([]);
  });
});

// Migration 0021 (S1-08c): the durable RBAC revision as spa_app sees it. The owner-side catalog,
// every trigger and the savepoint case are in test/db/rbac-revision.test.sql.
describe('migration 0021: rbac_revisions as spa_app', () => {
  const revisionOf = (tenantId: string) =>
    withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .select({ revision: schema.rbacRevisions.revision })
        .from(schema.rbacRevisions);
      return row?.revision ?? 0;
    });
  const addBranch = (tenantId: string, name: string) =>
    withTenant(tenantId, (tx) => tx.insert(schema.branches).values({ tenantId, name }));

  it('starts at 0 (no row), then advances at once on each changing statement', async () => {
    const tenantId = await createTestTenant('Spa revision');
    expect(await revisionOf(tenantId)).toBe(0);
    await addBranch(tenantId, 'A1');
    const first = await revisionOf(tenantId);
    expect(first).toBeGreaterThan(0);
    // Immediate: the changing transaction sees its own advance (a 3-row statement included).
    const inside = await withTenant(tenantId, async (tx) => {
      await tx
        .insert(schema.branches)
        .values(['A2', 'A3', 'A4'].map((name) => ({ tenantId, name })));
      const [row] = await tx.select().from(schema.rbacRevisions);
      return row?.revision;
    });
    expect(inside).toBeGreaterThan(first);
    expect(await revisionOf(tenantId)).toBe(inside);
  });

  // The value a rolled-back transaction saw (and might have tagged a cache entry with) is never
  // committed later: values come from a sequence, which a rollback does not rewind (no ABA).
  it('a rolled-back transaction leaves the revision unchanged, and its value is never reused', async () => {
    const tenantId = await createTestTenant('Spa revision rollback');
    await addBranch(tenantId, 'A1');
    const before = await revisionOf(tenantId);
    let discarded = 0;
    const failed = withTenant(tenantId, async (tx) => {
      await tx.insert(schema.branches).values({ tenantId, name: 'A2' });
      const [row] = await tx.select().from(schema.rbacRevisions);
      discarded = row!.revision;
      throw new Error('abort');
    });
    await expect(failed).rejects.toThrow('abort');
    expect(discarded).toBeGreaterThan(before);
    expect(await revisionOf(tenantId)).toBe(before);
    await addBranch(tenantId, 'A3');
    expect(await revisionOf(tenantId)).toBeGreaterThan(discarded);
  });

  it('concurrent changes: each commits its own new value, the last one is the largest', async () => {
    const tenantId = await createTestTenant('Spa revision concurrent');
    const seen = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        withTenant(tenantId, async (tx) => {
          await tx.insert(schema.branches).values({ tenantId, name: `B${i}` });
          const [row] = await tx.select().from(schema.rbacRevisions);
          return row!.revision;
        }),
      ),
    );
    expect(new Set(seen).size).toBe(8);
    expect(await revisionOf(tenantId)).toBe(Math.max(...seen));
  });

  it('spa_app cannot choose, lower or delete a revision, set the sequence, nor reach another tenant', async () => {
    const a = await createTestTenant('Spa revision A');
    const b = await createTestTenant('Spa revision B');
    await addBranch(a, 'A1');
    await addBranch(a, 'A2');
    await addBranch(b, 'B1');
    const aRevision = await revisionOf(a);
    // The revision column is never writable, rows never deletable, the sequence never settable.
    for (const statement of [
      sql`UPDATE rbac_revisions SET revision = 9223372036854775807`,
      sql`UPDATE rbac_revisions SET revision = 1`,
      sql`DELETE FROM rbac_revisions`,
      sql`INSERT INTO rbac_revisions (tenant_id, revision) VALUES (${a}, 99)`,
      sql`SELECT public.rbac_revision_bump()`,
      sql`SELECT setval('public.rbac_revision_seq', 1)`,
    ]) {
      expect(await sqlState(withTenant(a, (tx) => tx.execute(statement)))).toBe('42501');
    }
    // Another tenant's row: RLS hides it from reads, and writes cannot reach it.
    const peek = await withTenant(a, (tx) =>
      tx.select().from(schema.rbacRevisions).where(eq(schema.rbacRevisions.tenantId, b)),
    );
    expect(peek).toEqual([]);
    const cross = withTenant(a, (tx) =>
      tx.execute(sql`INSERT INTO rbac_revisions (tenant_id) VALUES (${b})`),
    );
    expect(await sqlState(cross)).toBe('42501');
    // Unchanged by every refused statement: A's value is the one its last branch commit left.
    expect(await revisionOf(a)).toBe(aRevision);
    expect(await revisionOf(b)).toBeGreaterThan(0);
  });

  // What the invoker bump and lockRbacRevision need (INSERT tenant_id, UPDATE updated_at) cannot
  // pick a value either: the revision_forward trigger assigns a fresh nextval on every write.
  it('the writes spa_app may do only ever advance its own tenant to a fresh value', async () => {
    const a = await createTestTenant('Spa revision touch');
    await addBranch(a, 'A1');
    const before = await revisionOf(a);
    await withTenant(a, (tx) => tx.execute(sql`UPDATE rbac_revisions SET updated_at = now()`));
    expect(await revisionOf(a)).toBeGreaterThan(before);
    const duplicate = withTenant(a, (tx) =>
      tx.execute(sql`INSERT INTO rbac_revisions (tenant_id) VALUES (${a})`),
    );
    expect(await sqlState(duplicate)).toBe('23505');
  });
});

describe('migrations 0000-0003: tenant tables', () => {
  const tenantId = uuidv7();
  let branchId: string;
  const query = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));

  beforeAll(async () => {
    // A populated table, so "missing context" cases cannot pass on a zero-row scan.
    await createTestTenant('Spa test', tenantId);
    branchId = await withTenant(tenantId, async (tx) => {
      const [branch] = await tx
        .insert(schema.branches)
        .values({ tenantId, name: 'Cơ sở 1' })
        .returning();
      await tx.insert(schema.tenantEncryptionKeys).values({
        tenantId,
        keyVersion: 1,
        masterKeyVersion: 1,
        masterKeyKcv: '0123456789abcdef',
        wrappedDekEnc: randomBytes(64),
        dekKcv: 'abcdef0123456789',
      });
      await tx.insert(schema.tenantIndexKeys).values({
        tenantId,
        masterKeyVersion: 1,
        masterKeyKcv: '0123456789abcdef',
        wrappedIndexKeyEnc: randomBytes(64),
        indexKeyKcv: 'abcdef0123456789',
      });
      // Column INSERT grants only (no server-set columns), so not Drizzle insert(): see 0003.
      const eventId = uuidv7();
      await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
        VALUES (${eventId}, ${tenantId}, 'tenant.updated', 1, '{}')`);
      await tx.execute(sql`INSERT INTO audit_logs
          (id, tenant_id, outbox_event_id, actor_kind, action, object_type, object_id)
        VALUES (${eventId}, ${tenantId}, ${eventId}, 'system', 'tenant.updated', 'tenant', ${tenantId})`);
      return branch!.id;
    });
  });

  afterAll(async () => {
    // spa_app cannot DELETE tenant_encryption_keys (owner decision 20/10 on #39) and tests have no
    // migrator credentials, so the key row and its tenant stay behind (tenants are never deleted,
    // test/support/tenant-fixture.ts): a random UUID v7 tenant that RLS hides from every other
    // tenant. No test may assume an empty table.
    await withTenant(tenantId, async (tx) => {
      await tx.delete(schema.branches).where(eq(schema.branches.tenantId, tenantId));
    });
  });

  it('connects as spa_app, without elevated attributes', async () => {
    const rows = await query(
      `SELECT current_user AS who, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows).toEqual([
      {
        who: 'spa_app',
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
      },
    ]);
  });

  it('denies DDL to spa_app', async () => {
    expect(await sqlState(query('CREATE TABLE public.s0_02b_probe (id int)'))).toBe('42501');
    expect(await sqlState(query('CREATE SCHEMA s0_02b_probe'))).toBe('42501');
    expect(await sqlState(query('ALTER TABLE tenants DISABLE ROW LEVEL SECURITY'))).toBe('42501');
    expect(await sqlState(query('DROP POLICY tenant_isolation ON branches'))).toBe('42501');
  });

  // outbox_events: since 0006 its tenant policy applies to spa_app and spa_migrator only, and two
  // spa_relay-only policies sit beside it (asserted in test/db/outbox-relay.test.ts). tenants: the
  // same since 0019 (S1-06c), with spa_platform's own policies (test/db/platform.test.ts).
  const TENANT_POLICY_ROLES: Partial<Record<(typeof TABLES)[number], string[]>> = {
    outbox_events: ['spa_app', 'spa_migrator'],
    tenants: ['spa_app', 'spa_migrator'],
  };

  it.each(TABLES)('%s: owned by spa_migrator, ENABLE + FORCE RLS, tenant policy', async (table) => {
    const rows = await query(
      `SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity,
              p.polname, p.polpermissive, p.polcmd, p.polroles::regrole[]::text[] AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS using_expr,
              pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
         FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
        WHERE c.oid = to_regclass('public.' || $1) AND p.polname = 'tenant_isolation'`,
      [table],
    );
    const expr = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";
    expect(rows).toEqual([
      {
        owner: 'spa_migrator',
        relrowsecurity: true,
        relforcerowsecurity: true,
        polname: 'tenant_isolation',
        polpermissive: true,
        polcmd: '*',
        roles: TENANT_POLICY_ROLES[table] ?? ['-'], // '-': PUBLIC
        using_expr: expr,
        check_expr: expr,
      },
    ]);
  });

  // Table-level privileges. tenant_encryption_keys and tenant_index_keys: SELECT and INSERT only
  // (UPDATE is per column, below; no DELETE), owner decisions 20/10 on #39 and 1(a) on #79.
  // outbox_events and audit_logs: SELECT, plus INSERT per column (below; append-only audit, S0-07a).
  const CRUD = { SELECT: true, INSERT: true, UPDATE: true, DELETE: true };
  const EXPECTED_PRIVILEGES: Record<(typeof TABLES)[number], Record<string, boolean>> = {
    // No INSERT or DELETE since 0009 (S1-03g): tenants are created only by provision_tenant (spa_platform INSERT revoked in 0027), nobody deletes them.
    // UPDATE per column since 0011 (S1-04b, below).
    tenants: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
    branches: CRUD,
    tenant_encryption_keys: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
    tenant_index_keys: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
    outbox_events: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
    audit_logs: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
  };
  const EXPECTED_ACL: Record<(typeof TABLES)[number], string> = {
    tenants: 'SELECT',
    branches: 'DELETE,INSERT,SELECT,UPDATE',
    tenant_encryption_keys: 'INSERT,SELECT',
    tenant_index_keys: 'INSERT,SELECT',
    outbox_events: 'SELECT',
    audit_logs: 'SELECT',
  };

  it.each(TABLES)('%s: spa_app has the expected table privileges only', async (table) => {
    const privileges = [
      'SELECT',
      'INSERT',
      'UPDATE',
      'DELETE',
      'TRUNCATE',
      'REFERENCES',
      'TRIGGER',
    ];
    const rows = await query(
      `SELECT p AS privilege, has_table_privilege('spa_app', to_regclass('public.' || $1), p) AS granted
         FROM unnest($2::text[]) AS p`,
      [table, privileges],
    );
    expect(Object.fromEntries(rows.map((r) => [r.privilege, r.granted]))).toEqual({
      ...EXPECTED_PRIVILEGES[table],
      TRUNCATE: false,
      REFERENCES: false,
      TRIGGER: false,
    });
  });

  // Grants to spa_relay (outbox_events only, migration 0006) are asserted in outbox-relay.test.ts;
  // spa_app's column grants in the next test. spa_platform: no table-level grant on tenants (INSERT revoked in 0027, S1-16i) and UPDATE of
  // tenants.name, status, updated_at (0011, S1-04b), SELECT of tenants list columns (0019 id; 0023 slug, name, status, created_at, updated_at); no
  // other column grant.
  it.each([...TABLES, 'channel_contacts', 'channel_avatars'] as const)(
    '%s: explicit grants only (owner, spa_app, spa_platform, spa_gateway), no PUBLIC',
    async (table) => {
      const [found] = await query(`SELECT to_regclass('public.' || $1) IS NOT NULL AS found`, [
        table,
      ]);
      expect(found, `public.${table} exists`).toEqual({ found: true });
      const acl = (from: string, extra = '') =>
        query(
          `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS privileges
           FROM ${from}
          WHERE c.oid = to_regclass('public.' || $1) AND a.grantee <> c.relowner
            AND a.grantee <> 'spa_relay'::regrole ${extra}
          GROUP BY 1 ORDER BY 1`,
          [table],
        );
      expect(await acl('pg_class c, aclexplode(c.relacl) a')).toEqual([
        {
          grantee: 'spa_app',
          privileges:
            table === 'channel_contacts' || table === 'channel_avatars'
              ? 'SELECT'
              : EXPECTED_ACL[table],
        },
      ]);
      // Column grants of anyone but spa_app (the next test) and spa_relay (outbox-relay.test.ts),
      // one row per column.
      const columnGrants = await query(
        `SELECT pg_get_userbyid(a.grantee) AS grantee, t.attname AS col,
                string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS privileges
           FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid, aclexplode(t.attacl) a
          WHERE c.oid = to_regclass('public.' || $1) AND a.grantee <> c.relowner
            AND a.grantee NOT IN ('spa_app'::regrole, 'spa_relay'::regrole)
          GROUP BY 1, 2 ORDER BY 1, 2`,
        [table],
      );
      expect(columnGrants).toEqual(
        table === 'tenants'
          ? [
              // The tenant directory (S1-06c, 0019; widened by S1-16b, 0023): list/detail columns.
              ...['created_at', 'id', 'name', 'slug', 'status', 'updated_at'].map((col) => ({
                grantee: 'spa_platform',
                col,
                privileges: 'SELECT', // its 0011 UPDATE of name, status, updated_at went in 0029
              })),
            ]
          : table === 'tenant_encryption_keys'
            ? // S2-07a, 0037; erd.md §2.1: only the eight TenantKeyRepository projection columns
              // for existing DEK reads under RLS. Gateway never creates keys.
              [
                'created_at',
                'dek_kcv',
                'id',
                'key_version',
                'master_key_kcv',
                'master_key_version',
                'tenant_id',
                'wrapped_dek_enc',
              ].map((col) => ({
                grantee: 'spa_gateway',
                col,
                privileges: 'SELECT',
              }))
            : table === 'tenant_index_keys'
              ? // S2-07a: existence probe only; never index key material or key writes.
                [{ grantee: 'spa_gateway', col: 'tenant_id', privileges: 'SELECT' }]
              : table === 'channel_contacts'
                ? // S15-15a, 0099: sync columns only; customer/exclusion actor stay in the API.
                  [
                    ...['channel_account_id', 'external_id', 'id', 'kind', 'tenant_id'].map(
                      (col) => ({
                        grantee: 'spa_gateway',
                        col,
                        privileges: 'INSERT,SELECT',
                      }),
                    ),
                    ...[
                      'account_status',
                      'alias_changed_at',
                      'alias_name',
                      'global_id',
                      'is_friend',
                      'last_synced_at',
                      'phone',
                      'phone_changed_at',
                    ].map((col) => ({
                      grantee: 'spa_gateway',
                      col,
                      privileges: 'INSERT,SELECT,UPDATE',
                    })),
                    ...['display_name', 'member_count'].map((col) => ({
                      grantee: 'spa_gateway',
                      col,
                      privileges: 'INSERT,UPDATE',
                    })),
                    ...['gone_at', 'history_pulled_at'].map((col) => ({
                      grantee: 'spa_gateway',
                      col,
                      privileges: 'SELECT,UPDATE',
                    })),
                    { grantee: 'spa_gateway', col: 'excluded_at', privileges: 'SELECT' },
                    { grantee: 'spa_gateway', col: 'updated_at', privileges: 'UPDATE' },
                  ].sort((a, b) => a.col.localeCompare(b.col))
                : table === 'channel_avatars'
                  ? // S26-01a, 0118: identity + source URL only; never storage_key or fetch state.
                    [
                      ...['channel_account_id', 'external_id', 'id', 'kind', 'tenant_id'].map(
                        (col) => ({
                          grantee: 'spa_gateway',
                          col,
                          privileges: 'INSERT,SELECT',
                        }),
                      ),
                      {
                        grantee: 'spa_gateway',
                        col: 'source_url',
                        privileges: 'INSERT,SELECT,UPDATE',
                      },
                      { grantee: 'spa_gateway', col: 'updated_at', privileges: 'UPDATE' },
                    ].sort((a, b) => a.col.localeCompare(b.col))
                  : [],
      );
    },
  );

  it('column grants: rewrap UPDATE of the key tables; audit/outbox INSERT without server-set columns', async () => {
    const rows = await query(
      `SELECT c.relname || '.' || a.attname AS col,
              string_agg(e.privilege_type, ',' ORDER BY e.privilege_type) AS privileges
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid, aclexplode(a.attacl) e
        WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
          AND e.grantee = 'spa_app'::regrole
        GROUP BY 1 ORDER BY 1`,
    );
    const rewrap = (table: string, wrapped: string) =>
      ['master_key_kcv', 'master_key_version', 'updated_at', wrapped].map((c) => ({
        col: `${table}.${c}`,
        privileges: 'UPDATE',
      }));
    const insert = (table: string, columns: string[]) =>
      columns.map((c) => ({ col: `${table}.${c}`, privileges: 'INSERT' }));
    expect(rows).toEqual(
      [
        // S11-02a, migration 0102: app accounts and credentials; keys and creation time stay fixed.
        ...[
          'id',
          'tenant_id',
          'phone_enc',
          'phone_bidx',
          'key_version',
          'phone_verified_at',
          'terms_accepted_at',
          'terms_version',
        ].map((c) => ({ col: `customer_accounts.${c}`, privileges: 'INSERT,SELECT' })),
        { col: 'customer_accounts.customer_id', privileges: 'INSERT,SELECT,UPDATE' },
        { col: 'customer_accounts.created_at', privileges: 'SELECT' },
        { col: 'customer_accounts.updated_at', privileges: 'SELECT,UPDATE' },
        { col: 'customer_credentials.tenant_id', privileges: 'INSERT,SELECT' },
        { col: 'customer_credentials.customer_account_id', privileges: 'INSERT,SELECT' },
        { col: 'customer_credentials.password_hash', privileges: 'INSERT,SELECT,UPDATE' },
        ...['password_changed_at', 'created_at'].map((c) => ({
          col: `customer_credentials.${c}`,
          privileges: 'SELECT',
        })),
        ...['failed_count', 'locked_until', 'lockout_level', 'updated_at'].map((c) => ({
          col: `customer_credentials.${c}`,
          privileges: 'SELECT,UPDATE',
        })),
        ...[
          'id',
          'tenant_id',
          'phone_enc',
          'phone_bidx',
          'key_version',
          'purpose',
          'source',
          'issued_by',
          'sender_channel_account_id',
          'lookup_uid',
          'lookup_global_id',
          'customer_account_id',
          'customer_id',
          'code_digest',
          'digest_key_version',
          'expires_at',
          'resend_after',
          'lookup_at',
        ].map((c) => ({
          col: `customer_verification_codes.${c}`,
          privileges: 'INSERT,SELECT',
        })),
        ...['failed_count', 'consumed_at', 'invalidated_at', 'updated_at'].map((c) => ({
          col: `customer_verification_codes.${c}`,
          privileges: 'SELECT,UPDATE',
        })),
        { col: 'customer_verification_codes.code_enc', privileges: 'INSERT,SELECT,UPDATE' },
        { col: 'customer_verification_codes.created_at', privileges: 'SELECT' },
        ...[
          'id',
          'tenant_id',
          'verification_code_id',
          'purpose',
          'phone_bidx',
          'token_digest',
          'expires_at',
        ].map((c) => ({
          col: `customer_verification_tickets.${c}`,
          privileges: 'INSERT,SELECT',
        })),
        ...['consumed_at', 'invalidated_at', 'updated_at'].map((c) => ({
          col: `customer_verification_tickets.${c}`,
          privileges: 'SELECT,UPDATE',
        })),
        { col: 'customer_verification_tickets.created_at', privileges: 'SELECT' },
        ...['id', 'tenant_id', 'customer_account_id', 'token_digest', 'expires_at'].map((c) => ({
          col: `customer_sessions.${c}`,
          privileges: 'INSERT,SELECT',
        })),
        ...['last_seen_at', 'revoked_at', 'revoke_reason', 'updated_at'].map((c) => ({
          col: `customer_sessions.${c}`,
          privileges: 'SELECT,UPDATE',
        })),
        { col: 'customer_sessions.created_at', privileges: 'SELECT' },
        // S12-03a, migration 0110: endpoint/keys envelopes stay encrypted; bindings are immutable.
        ...[
          'id',
          'tenant_id',
          'customer_account_id',
          'customer_session_id',
          'endpoint_enc',
          'p256dh_enc',
          'auth_enc',
          'key_version',
          'endpoint_bidx',
          'last_seen_at',
        ].map((c) => ({
          col: `customer_push_subscriptions.${c}`,
          privileges: [
            'endpoint_enc',
            'p256dh_enc',
            'auth_enc',
            'key_version',
            'endpoint_bidx',
            'last_seen_at',
          ].includes(c)
            ? 'INSERT,SELECT,UPDATE'
            : 'INSERT,SELECT',
        })),
        { col: 'customer_push_subscriptions.created_at', privileges: 'SELECT' },
        { col: 'customer_push_subscriptions.updated_at', privileges: 'SELECT,UPDATE' },
        // S10-03, migration 0087: column-only publication grants; identity and creation time stay fixed.
        ...[
          'portal_settings.enabled',
          'portal_settings.display_name',
          'portal_settings.intro',
          'portal_settings.primary_color',
          'portal_settings.logo_key',
          'portal_settings.cover_key',
          'portal_settings.show_prices',
          'portal_settings.sender_channel_account_id',
          'portal_settings.visit_reminder_text',
          'portal_settings.consent_text_version',
          'portal_settings.terms_version',
          'portal_settings.clinical_default_photos_visible',
          'portal_settings.clinical_default_notes_visible',
          'portal_settings.version',
          'portal_settings.updated_by',
          'portal_settings.updated_at',
          'portal_branches.published',
          'portal_branches.public_phone_e164',
          'portal_branches.zalo_url',
          'portal_branches.sort_order',
          'portal_branches.version',
          'portal_branches.updated_by',
          'portal_branches.updated_at',
          'portal_services.published',
          'portal_services.public_description',
          'portal_services.sort_order',
          'portal_services.version',
          'portal_services.updated_by',
          'portal_services.updated_at',
        ].map((col) => ({ col, privileges: 'INSERT,SELECT,UPDATE' })),
        ...[
          'portal_settings.tenant_id',
          'portal_settings.created_at',
          'portal_branches.tenant_id',
          'portal_branches.branch_id',
          'portal_branches.created_at',
          'portal_services.tenant_id',
          'portal_services.service_id',
          'portal_services.created_at',
        ].map((col) => ({ col, privileges: 'INSERT,SELECT' })),
        // S2-05c, migration 0036
        { col: 'attachments.attempts', privileges: 'UPDATE' },
        { col: 'attachments.duration_ms', privileges: 'UPDATE' },
        { col: 'attachments.error_code', privileges: 'UPDATE' },
        { col: 'attachments.height', privileges: 'UPDATE' },
        { col: 'attachments.mime_type', privileges: 'UPDATE' },
        { col: 'attachments.size_bytes', privileges: 'UPDATE' },
        { col: 'attachments.source_url', privileges: 'UPDATE' },
        { col: 'attachments.status', privileges: 'UPDATE' },
        { col: 'attachments.storage_key', privileges: 'UPDATE' },
        { col: 'attachments.stored_at', privileges: 'UPDATE' },
        { col: 'attachments.thumbnail_key', privileges: 'UPDATE' },
        { col: 'attachments.updated_at', privileges: 'UPDATE' },
        { col: 'attachments.width', privileges: 'UPDATE' },
        // S15-02a, migration 0092: the default flag of an account-branch link.
        { col: 'channel_account_branches.is_default', privileges: 'UPDATE' },
        { col: 'channel_account_branches.updated_at', privileges: 'UPDATE' },
        // S15-09a, migration 0096: lookup state and conflict resolution only.
        ...[
          'zalo_profile_lookups.attempts',
          'zalo_profile_lookups.last_error',
          'zalo_profile_lookups.next_attempt_at',
          'zalo_profile_lookups.status',
          'zalo_profile_lookups.updated_at',
          'customer_identity_conflicts.resolved_at',
          'customer_identity_conflicts.resolved_by',
          'customer_identity_conflicts.status',
          'customer_identity_conflicts.updated_at',
        ].map((col) => ({ col, privileges: 'UPDATE' })),
        // S15-14a, migration 0098: a globalId only follows a merge; provisional profile flag.
        ...[
          'customer_global_ids.customer_id',
          'customer_global_ids.updated_at',
          'customers.provisional',
        ].map((col) => ({ col, privileges: 'UPDATE' })),
        { col: 'customer_merges.actor_kind', privileges: 'INSERT' },
        // S15-15a, migration 0099: only the API owns the customer link and exclusion pair.
        ...[
          'channel_contacts.alias_synced_at',
          'channel_contacts.customer_id',
          'channel_contacts.excluded_at',
          'channel_contacts.excluded_by_user_id',
          'channel_contacts.phone_synced_at',
          'channel_contacts.updated_at',
        ].map((col) => ({ col, privileges: 'UPDATE' })),
        // S26-01a, migration 0118: the API owns the fetch state; INSERT mirrors the gateway's six columns.
        ...insert('channel_avatars', [
          'channel_account_id',
          'external_id',
          'id',
          'kind',
          'tenant_id',
        ]),
        { col: 'channel_avatars.source_url', privileges: 'INSERT,UPDATE' },
        ...[
          'attempts',
          'fetched_at',
          'last_error',
          'mime_type',
          'next_attempt_at',
          'status',
          'storage_key',
          'updated_at',
        ].map((c) => ({ col: `channel_avatars.${c}`, privileges: 'UPDATE' })),
        // S15-22b, migration 0101: zalo_sync -> zalo|booking only (trigger source_guard).
        { col: 'customers.source', privileges: 'UPDATE' },
        // S2-03, migration 0032: projected account reads; server-stamped status events.
        { col: 'channel_account_status_events.at', privileges: 'INSERT' },
        { col: 'channel_account_status_events.channel_account_id', privileges: 'INSERT' },
        { col: 'channel_account_status_events.close_code', privileges: 'INSERT' },
        { col: 'channel_account_status_events.from_state', privileges: 'INSERT' },
        { col: 'channel_account_status_events.id', privileges: 'INSERT' },
        { col: 'channel_account_status_events.reason', privileges: 'INSERT' },
        { col: 'channel_account_status_events.tenant_id', privileges: 'INSERT' },
        { col: 'channel_account_status_events.to_state', privileges: 'INSERT' },
        { col: 'channel_accounts.branch_id', privileges: 'INSERT,SELECT' },
        { col: 'channel_accounts.close_code', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.created_at', privileges: 'SELECT' },
        { col: 'channel_accounts.created_by', privileges: 'INSERT,SELECT' },
        { col: 'channel_accounts.desired_state', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.display_name', privileges: 'SELECT' },
        { col: 'channel_accounts.id', privileges: 'INSERT,SELECT' },
        { col: 'channel_accounts.kind', privileges: 'INSERT,SELECT' },
        { col: 'channel_accounts.last_connected_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.last_event_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.last_probe_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.last_status_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.lifecycle', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.removed_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.self_uid', privileges: 'SELECT' },
        { col: 'channel_accounts.send_limits', privileges: 'SELECT' },
        { col: 'channel_accounts.session_key_version', privileges: 'SELECT' },
        { col: 'channel_accounts.session_state', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.status_changed_at', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.status_reason', privileges: 'SELECT,UPDATE' },
        { col: 'channel_accounts.tenant_id', privileges: 'INSERT,SELECT' },
        { col: 'channel_accounts.updated_at', privileges: 'SELECT,UPDATE' },
        // S2-05a, migration 0034
        { col: 'channel_events_raw.channel_account_id', privileges: 'INSERT' },
        { col: 'channel_events_raw.event_type', privileges: 'INSERT' },
        { col: 'channel_events_raw.external_event_id', privileges: 'INSERT' },
        { col: 'channel_events_raw.id', privileges: 'INSERT' },
        { col: 'channel_events_raw.payload', privileges: 'INSERT' },
        { col: 'channel_events_raw.stream_at', privileges: 'INSERT' },
        { col: 'channel_events_raw.stream_id', privileges: 'INSERT' },
        { col: 'channel_events_raw.tenant_id', privileges: 'INSERT' },
        // S3-02a, migration 0042: append-only INSERTs exclude server-stamped created_at.
        ...insert('customer_assignee_events', [
          'action',
          'actor_user_id',
          'conversation_id',
          'customer_id',
          'id',
          'kind',
          'source',
          'tenant_id',
          'user_id',
        ]),
        ...insert('conversation_response_events', [
          'branch_id',
          'conversation_id',
          'id',
          'inbound_at',
          'origin',
          'responded_at',
          'responder_user_id',
          'response_seconds',
          'tenant_id',
        ]),
        { col: 'conversations.awaiting_reply_since', privileges: 'UPDATE' },
        { col: 'conversations.sla_notified_since', privileges: 'UPDATE' },
        // S3-02b, migration 0043: exact column grants for notes, replies and notifications.
        ...insert('internal_notes', [
          'author_user_id',
          'body',
          'branch_id',
          'conversation_id',
          'id',
          'tenant_id',
        ]),
        { col: 'internal_notes.deleted_at', privileges: 'UPDATE' },
        { col: 'internal_notes.updated_at', privileges: 'UPDATE' },
        { col: 'quick_replies.body', privileges: 'UPDATE' },
        { col: 'quick_replies.title', privileges: 'UPDATE' },
        { col: 'quick_replies.updated_at', privileges: 'UPDATE' },
        { col: 'quick_replies.version', privileges: 'UPDATE' },
        { col: 'notifications.read_at', privileges: 'UPDATE' },
        { col: 'notifications.updated_at', privileges: 'UPDATE' },
        // S3-04a, migration 0046.
        ...insert('consents', [
          'branch_id',
          'customer_id',
          'id',
          'kind',
          'method',
          'recorded_by',
          'status',
          'tenant_id',
          'text_version',
        ]),
        ...insert('customer_clinical_notes', [
          'appointment_id',
          'author_user_id',
          'body_enc',
          'branch_id',
          'customer_id',
          'id',
          'key_version',
          'kind',
          'tenant_id',
        ]),
        // S3-05a, migration 0048: never endpoint_bidx (upsert key), tenant_id, id or created_at.
        ...[
          'auth_enc',
          'device_label',
          'endpoint_enc',
          'failure_count',
          'key_version',
          'last_failure_at',
          'last_success_at',
          'p256dh_enc',
          'platform',
          'session_id',
          'updated_at',
          'user_id',
        ].map((c) => ({ col: `push_subscriptions.${c}`, privileges: 'UPDATE' })),
        ...[
          'kinds_disabled',
          'push_enabled',
          'quiet_enabled',
          'quiet_end',
          'quiet_mode',
          'quiet_start',
          'updated_at',
        ].map((c) => ({ col: `user_notification_settings.${c}`, privileges: 'UPDATE' })),
        // S3-04b, migration 0047.
        ...insert('customer_clinical_photos', [
          // S13-03a, migration 0109.
          'appointment_id',
          'customer_id',
          'id',
          'kind',
          'mime_type',
          'size_bytes',
          'storage_key',
          'taken_on',
          'tenant_id',
          'uploaded_by',
        ]),
        { col: 'customer_clinical_profiles.allergies_enc', privileges: 'INSERT,UPDATE' },
        { col: 'customer_clinical_profiles.contraindications_enc', privileges: 'INSERT,UPDATE' },
        { col: 'customer_clinical_profiles.customer_id', privileges: 'INSERT' },
        { col: 'customer_clinical_profiles.id', privileges: 'INSERT' },
        { col: 'customer_clinical_profiles.key_version', privileges: 'INSERT,UPDATE' },
        { col: 'customer_clinical_profiles.skin_condition_enc', privileges: 'INSERT,UPDATE' },
        { col: 'customer_clinical_profiles.tenant_id', privileges: 'INSERT' },
        { col: 'customer_clinical_profiles.updated_at', privileges: 'UPDATE' },
        { col: 'customer_clinical_profiles.updated_by', privileges: 'INSERT,UPDATE' },
        { col: 'customer_clinical_profiles.version', privileges: 'UPDATE' },
        // S3-03b, migration 0045.
        ...insert('customer_notes', ['author_user_id', 'body', 'customer_id', 'id', 'tenant_id']),
        { col: 'customer_tag_defs.archived_at', privileges: 'UPDATE' },
        { col: 'customer_tag_defs.color', privileges: 'UPDATE' },
        { col: 'customer_tag_defs.name', privileges: 'UPDATE' },
        { col: 'customer_tag_defs.updated_at', privileges: 'UPDATE' },
        { col: 'customer_field_defs.archived_at', privileges: 'UPDATE' },
        { col: 'customer_field_defs.label', privileges: 'UPDATE' },
        { col: 'customer_field_defs.options', privileges: 'UPDATE' },
        { col: 'customer_field_defs.sort_order', privileges: 'UPDATE' },
        { col: 'customer_field_defs.updated_at', privileges: 'UPDATE' },
        { col: 'customer_field_defs.version', privileges: 'UPDATE' },
        { col: 'customer_notes.deleted_at', privileges: 'UPDATE' },
        { col: 'customer_notes.updated_at', privileges: 'UPDATE' },
        // S3-11a, migration 0050: append-only, no created_at.
        ...insert('customer_phone_claims', [
          'created_by',
          'customer_id',
          'tenant_id',
          'value_bidx',
        ]),
        // S4-02a, migration 0052: column UPDATE only, never a key column.
        ...[
          'services.archived_at',
          'services.category',
          'services.cleanup_minutes',
          'services.description',
          'services.duration_minutes',
          // S28-02a, migration 0122: catalogue image key.
          'services.image_key',
          'services.name',
          'services.price_vnd',
          'services.requires_doctor',
          'services.resource_kind',
          'services.sort_order',
          'services.status',
          'services.updated_at',
          // S4-05b, migration 0059: optimistic lock.
          'services.version',
          'branch_services.cleanup_minutes',
          'branch_services.duration_minutes',
          'branch_services.enabled',
          'branch_services.updated_at',
          'resources.archived_at',
          'resources.capacity',
          'resources.kind',
          'resources.name',
          'resources.status',
          'resources.updated_at',
          'resources.version',
          // S4-02a2, migration 0053: never auto_approve or a key column.
          'branch_opening_hours.closes_at',
          'branch_opening_hours.updated_at',
          'branch_closures.reason',
          'branch_closures.updated_at',
          'branch_booking_settings.max_advance_days',
          'branch_booking_settings.min_lead_minutes',
          'branch_booking_settings.slot_step_minutes',
          'branch_booking_settings.updated_at',
          'branch_booking_settings.use_shifts',
          'branch_booking_settings.version',
          // S4-02b, migration 0054: never a key column.
          'branch_performers.is_doctor',
          'branch_performers.status',
          'branch_performers.updated_at',
          // S5-02a, migration 0061: template metadata only; segments have no UPDATE grant.
          'shift_templates.name',
          'shift_templates.status',
          'shift_templates.updated_at',
          'shift_templates.version',
          'shifts.ends_at',
          'shifts.starts_at',
          'shifts.updated_at',
          'shifts.version',
          // S16-04a, migration 0089: weekly template only, never the identifying/day fields.
          'staff_weekly_schedules.template_id',
          'staff_weekly_schedules.updated_at',
          'staff_weekly_schedules.version',
          // S5-03a, migration 0063: request decisions only, never identifying/request fields.
          'time_off_requests.decided_at',
          'time_off_requests.decided_by',
          'time_off_requests.decision_reason',
          'time_off_requests.status',
          'time_off_requests.updated_at',
          'time_off_requests.version',
          'shift_swap_requests.decided_at',
          'shift_swap_requests.decided_by',
          'shift_swap_requests.decision_reason',
          'shift_swap_requests.status',
          'shift_swap_requests.updated_at',
          'shift_swap_requests.version',
          // S4-03a, migration 0055: never a key, customer-supplied or consent column.
          'appointments.blocked_until',
          'appointments.customer_not_notified',
          'appointments.ends_at',
          'appointments.internal_note',
          'appointments.performer_ack_at',
          'appointments.performer_ack_by',
          'appointments.performer_user_id',
          'appointments.preferred_performer_user_id',
          'appointments.proposed_ends_at',
          'appointments.proposed_expires_at',
          'appointments.proposed_starts_at',
          'appointments.resource_id',
          'appointments.starts_at',
          'appointments.status',
          'appointments.updated_at',
          'appointments.version',
          // S5-03b, migration 0064: delivery metadata only.
          'appointment_reminders.outbound_message_id',
          'appointment_reminders.reason_code',
          'appointment_reminders.sent_at',
          'appointment_reminders.status',
          'appointment_reminders.updated_at',
          // S6-02a, migration 0066: opt-out state only, never tenant_id or customer_id.
          'opt_outs.changed_at',
          'opt_outs.changed_by',
          'opt_outs.source',
          'opt_outs.source_message_id',
          'opt_outs.source_message_sent_at',
          'opt_outs.status',
          'opt_outs.updated_at',
          // S6-03a, migration 0067: never branch, sending account, kind or creator.
          'segments.archived_at',
          'segments.filter',
          'segments.filter_version',
          'segments.name',
          'segments.status',
          'segments.updated_at',
          'segments.version',
          'campaigns.approved_at',
          'campaigns.approved_by',
          'campaigns.cancelled_at',
          'campaigns.completed_at',
          'campaigns.edited_since_approval',
          'campaigns.ends_at',
          'campaigns.filter_snapshot',
          'campaigns.filter_version',
          // US-CMP-26, migration 0146: the one image of a broadcast.
          'campaigns.image_height',
          'campaigns.image_key',
          'campaigns.image_mime',
          'campaigns.image_size',
          'campaigns.image_width',
          'campaigns.include_open_conversations',
          'campaigns.include_recent_contacts',
          'campaigns.last_tick_at',
          'campaigns.link_origin',
          'campaigns.lookup_unknown',
          'campaigns.message_first',
          'campaigns.name',
          'campaigns.pause_reason',
          'campaigns.paused_at',
          'campaigns.paused_by',
          'campaigns.rejection_reason',
          'campaigns.rules_snapshot',
          'campaigns.segment_baseline_at',
          'campaigns.segment_id',
          'campaigns.starts_at',
          'campaigns.status',
          'campaigns.steps',
          'campaigns.template',
          'campaigns.trigger',
          'campaigns.updated_at',
          'campaigns.version',
          // S7-03a, migration 0075: enrollment state only; source and identity stay fixed.
          'campaign_enrollments.current_step',
          'campaign_enrollments.ended_at',
          'campaign_enrollments.status',
          'campaign_enrollments.stop_reason',
          'campaign_enrollments.updated_at',
          'campaign_enrollments.version',
          // S6-04a / S7-03b, migrations 0069 / 0076: recipient state and late-bound conversation;
          // never campaign, account, customer, enrollment, step or due time.
          'campaign_recipients.conversation_id',
          'campaign_recipients.decided_at',
          'campaign_recipients.lookup_at',
          'campaign_recipients.lookup_attempts',
          'campaign_recipients.message_id',
          'campaign_recipients.message_sent_at',
          'campaign_recipients.prior_message_id',
          'campaign_recipients.prior_message_sent_at',
          'campaign_recipients.prior_queued_at',
          'campaign_recipients.queued_at',
          'campaign_recipients.reason_code',
          'campaign_recipients.replied_at',
          'campaign_recipients.resend_count',
          'campaign_recipients.status',
          'campaign_recipients.updated_at',
          // S7-02b: import/export state only; actor, snapshot and counts stay fixed.
          'customer_imports.confirmed_by',
          'customer_imports.confirmed_at',
          'customer_imports.status',
          'customer_imports.processed_rows',
          'customer_imports.created_count',
          'customer_imports.duplicate_count',
          'customer_imports.invalid_count',
          'customer_imports.errors',
          'customer_imports.failure_code',
          'customer_imports.file_deleted_at',
          'customer_imports.completed_at',
          'customer_imports.version',
          'customer_imports.updated_at',
          'customer_imports.lookup_account_id',
          'customer_imports.segment_id',
          'customer_imports.lookup_status',
          'customer_imports.file_expires_at',
          // Match import, migration 0143.
          'customer_import_rows.applied_at',
          'customer_import_rows.customer_id',
          'customer_import_rows.filled_fields',
          'customer_import_rows.hint_customer_id',
          'customer_import_rows.kept_fields',
          'customer_import_rows.matched_by',
          'customer_import_rows.outcome',
          'customer_import_rows.reason',
          'customer_import_rows.updated_at',
          'customer_import_rows.warning',
          'customer_import_rows.lookup_at',
          'customer_import_rows.lookup_attempts',
          'customer_import_rows.found_uid',
          'customer_import_rows.found_global_id',
          'customer_import_rows.found_name',
          // S36-01a, migration 0152: call state only; branch, customer and direction stay fixed.
          'calls.answered_at',
          'calls.ended_at',
          'calls.updated_at',
          // S36-05a, migration 0153.
          'call_duty.updated_at',
          'customer_exports.status',
          'customer_exports.file_key',
          'customer_exports.file_expires_at',
          'customer_exports.file_deleted_at',
          'customer_exports.failure_code',
          'customer_exports.completed_at',
          'customer_exports.version',
          'customer_exports.updated_at',
          // S8-03a, migration 0079: product and supplier edits only (17 UPDATE columns total).
          'products.archived_at',
          'products.base_unit',
          'products.category',
          'products.code',
          // S28-02a, migration 0122: catalogue image key.
          'products.image_key',
          'products.name',
          // S25-01, migration 0114: sale_price_vnd column grant.
          'products.sale_price_vnd',
          'products.status',
          'products.updated_at',
          'products.version',
          'suppliers.archived_at',
          'suppliers.contact_name',
          'suppliers.email',
          'suppliers.name',
          'suppliers.note',
          'suppliers.phone_e164',
          'suppliers.status',
          'suppliers.updated_at',
          'suppliers.version',
          // S8-03b, migration 0080: metadata only; warehouse branch and norm identity stay immutable.
          'warehouses.archived_at',
          'warehouses.is_default',
          'warehouses.name',
          'warehouses.status',
          'warehouses.updated_at',
          'warehouses.version',
          'service_material_norm_sets.updated_at',
          'service_material_norm_sets.updated_by',
          'service_material_norm_sets.version',
          'inventory_settings.auto_deduct_enabled',
          'inventory_settings.auto_deduct_enabled_at',
          'inventory_settings.expiry_alert_days',
          'inventory_settings.require_second_approver',
          'inventory_settings.updated_at',
          'inventory_settings.updated_by',
          'inventory_settings.version',
          'stock_min_levels.min_quantity',
          'stock_min_levels.updated_at',
          'stock_min_levels.updated_by',
          'stock_min_levels.version',
          // S8-05, migration 0084: purchase-order state and receipt quantity only.
          'purchase_order_lines.ordered_entered_quantity',
          'purchase_order_lines.ordered_quantity',
          'purchase_order_lines.ordered_unit',
          'purchase_order_lines.ordered_unit_factor',
          'purchase_order_lines.received_quantity',
          'purchase_order_lines.updated_at',
          'purchase_orders.approved_at',
          'purchase_orders.approved_by',
          'purchase_orders.cancel_reason',
          'purchase_orders.cancelled_at',
          'purchase_orders.cancelled_by',
          'purchase_orders.close_reason',
          'purchase_orders.closed_short',
          'purchase_orders.completed_at',
          'purchase_orders.note',
          'purchase_orders.status',
          'purchase_orders.updated_at',
          'purchase_orders.version',
        ].map((col) => ({ col, privileges: 'UPDATE' })),
        // S4-03a, migration 0055: append-only, no created_at.
        ...insert('appointment_status_history', [
          'actor_kind',
          'actor_user_id',
          'appointment_id',
          'from_status',
          'id',
          'reason',
          'reason_code',
          'tenant_id',
          'to_status',
        ]),
        // S5-03a, migration 0063: server-stamped, append-only request history.
        ...insert('time_off_request_history', [
          'actor_user_id',
          'from_status',
          'id',
          'request_id',
          'tenant_id',
          'to_status',
        ]),
        ...insert('shift_swap_request_history', [
          'actor_user_id',
          'from_status',
          'id',
          'request_id',
          'tenant_id',
          'to_status',
        ]),
        // S6-03b, migration 0068: append-only campaign status history, no created_at.
        ...insert('campaign_status_history', [
          'actor_user_id',
          'campaign_id',
          'from_status',
          'id',
          'reason_code',
          'tenant_id',
          'to_status',
        ]),
        // S8-04a, migration 0081: append-only stock records, no server-stamped created_at.
        ...insert('stock_documents', [
          'actor_kind',
          'appointment_id',
          'code',
          'created_by',
          'customer_order_id',
          'dest_warehouse_id',
          'id',
          'idempotency_key',
          'kind',
          'note',
          'reason_code',
          'request_hash',
          'reverses_document_id',
          'source',
          'tenant_id',
          'warehouse_id',
        ]),
        ...insert('stock_auto_deduction_claims', ['appointment_id', 'tenant_id']),
        ...insert('stock_pending_issues', [
          'appointment_id',
          'id',
          'product_id',
          'reason_code',
          'shortage_quantity',
          'source_document_id',
          'tenant_id',
          'warehouse_id',
        ]),
        ...insert('stock_pending_issue_resolutions', [
          'actor_user_id',
          'document_id',
          'id',
          'outcome',
          'pending_issue_id',
          'reason',
          'tenant_id',
        ]),
        // S36-01a, migration 0152: in-app calls; created_at is server-stamped.
        ...insert('calls', ['id', 'tenant_id', 'branch_id', 'customer_id', 'direction']),
        ...['status', 'staff_user_id', 'ringing_at'].map((c) => ({
          col: `calls.${c}`,
          privileges: 'INSERT,UPDATE',
        })),
        // S36-05a, migration 0153: staff on duty; only the end of the duty changes.
        ...insert('call_duty', ['tenant_id', 'user_id']),
        { col: 'call_duty.on_until', privileges: 'INSERT,UPDATE' },
        // S19-01a, migration 0106: orders (state columns updatable), immutable items, payment ledger.
        ...insert('customer_orders', [
          'id',
          'tenant_id',
          'customer_id',
          'branch_id',
          'created_by',
          'idempotency_key',
          'request_hash',
        ]),
        ...insert('customer_order_items', [
          'id',
          'tenant_id',
          'order_id',
          'kind',
          'service_id',
          'customer_package_id',
          'unit_price_vnd',
          'product_id',
          'quantity',
          'cost_total_vnd',
          'voucher_id',
          'voucher_name',
          'face_value_vnd',
          'valid_days',
        ]),
        ...insert('customer_payments', [
          'id',
          'tenant_id',
          'customer_id',
          'order_id',
          'branch_id',
          'amount_vnd',
          'method',
          'kind',
          'reverses_payment_id',
          'reason',
          'actor_user_id',
          'grant_source',
          'expires_on',
          'grant_id',
          'order_item_id',
          'close_reason',
        ]),
        // S33-02a, migration 0138: the append-only ledger of returned order lines.
        ...insert('customer_order_returns', [
          'id',
          'tenant_id',
          'branch_id',
          'order_item_id',
          'quantity',
          'value_vnd',
          'handling',
          'grant_id',
          'reason',
          'idempotency_key',
          'request_hash',
          'line_no',
          'actor_user_id',
        ]),
        ...['status', 'cancel_reason', 'version', 'updated_at'].map((c) => ({
          col: `customer_orders.${c}`,
          privileges: 'UPDATE',
        })),
        // S13-01a, migration 0108: packages, their service lines and the append-only usage ledger.
        ...insert('customer_packages', [
          'id',
          'tenant_id',
          'customer_id',
          'catalog_package_id',
          'created_by',
          // S31-03, migration 0133: fixed at sale.
          'kind',
          'valid_days',
        ]),
        ...['title', 'branch_id', 'expires_on', 'reference_price_vnd', 'internal_note'].map(
          (c) => ({
            col: `customer_packages.${c}`,
            privileges: 'INSERT,UPDATE',
          }),
        ),
        ...[
          'status',
          'cancel_reason',
          'version',
          'updated_at',
          // S31-06, migration 0136: reminder marks set by the expiry job.
          'expiring_7_at',
          'expiring_1_at',
        ].map((c) => ({
          col: `customer_packages.${c}`,
          privileges: 'UPDATE',
        })),
        ...insert('customer_package_items', [
          'id',
          'tenant_id',
          'package_id',
          'service_id',
          'price_vnd',
        ]),
        { col: 'customer_package_items.sessions_included', privileges: 'INSERT,UPDATE' },
        { col: 'customer_package_items.updated_at', privileges: 'UPDATE' },
        ...insert('customer_package_usages', [
          'id',
          'tenant_id',
          'package_id',
          'package_item_id',
          'kind',
          'appointment_id',
          'reverses_usage_id',
          'reason',
          'actor_user_id',
          // S31-04, migration 0134: sessions taken by the expiry entry.
          'sessions',
          // S33-01a, migration 0142: the balance grant of a conversion entry.
          'grant_id',
        ]),
        // S13-08a, migration 0111: the service package catalogue (table-level SELECT/DELETE/INSERT of
        // portal_packages do not show here). Imports and packages have no DELETE.
        // S31-03, migration 0133: kind is set once; valid_days of the catalogue stays editable.
        ...insert('service_packages', ['id', 'tenant_id', 'created_by', 'kind']),
        ...[
          'name',
          'description',
          'reference_price_vnd',
          'sort_order',
          'updated_by',
          'valid_days',
        ].map((c) => ({
          col: `service_packages.${c}`,
          privileges: 'INSERT,UPDATE',
        })),
        ...['image_key', 'status', 'archived_at', 'version', 'updated_at'].map((c) => ({
          col: `service_packages.${c}`,
          privileges: 'UPDATE',
        })),
        // S32-04, migration 0131: the voucher catalogue (no DELETE, as service_packages).
        ...insert('vouchers', ['id', 'tenant_id', 'created_by']),
        ...[
          'name',
          'face_value_vnd',
          'sale_price_vnd',
          'valid_days',
          'sort_order',
          'updated_by',
        ].map((c) => ({ col: `vouchers.${c}`, privileges: 'INSERT,UPDATE' })),
        ...['status', 'archived_at', 'version', 'updated_at'].map((c) => ({
          col: `vouchers.${c}`,
          privileges: 'UPDATE',
        })),
        ...insert('service_package_items', ['id', 'tenant_id', 'package_id', 'service_id']),
        { col: 'service_package_items.sessions_included', privileges: 'INSERT,UPDATE' },
        { col: 'service_package_items.updated_at', privileges: 'UPDATE' },
        ...[
          'published',
          'public_description',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
        ].map((c) => ({ col: `portal_packages.${c}`, privileges: 'UPDATE' })),
        // Migration 0121: publication of retail products, same shape as portal_packages.
        ...[
          'published',
          'public_description',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
        ].map((c) => ({ col: `portal_products.${c}`, privileges: 'UPDATE' })),
        ...insert('service_package_imports', [
          'id',
          'tenant_id',
          'created_by',
          'file_key',
          'file_bytes',
          'row_count',
          'preview_valid',
          'preview_duplicate',
          'preview_invalid',
          'file_expires_at',
        ]),
        { col: 'service_package_imports.errors', privileges: 'INSERT,UPDATE' },
        ...[
          'confirmed_by',
          'confirmed_at',
          'status',
          'processed_rows',
          'created_count',
          'updated_count',
          'invalid_count',
          'failure_code',
          'file_deleted_at',
          'completed_at',
          'version',
          'updated_at',
        ].map((c) => ({ col: `service_package_imports.${c}`, privileges: 'UPDATE' })),
        // S25-04b, migration 0117: product catalog import (like service_package_imports, no DELETE).
        ...insert('product_imports', [
          'id',
          'tenant_id',
          'created_by',
          'file_key',
          'file_bytes',
          'content_sha256',
          'row_count',
          'preview',
          'file_expires_at',
        ]),
        { col: 'product_imports.errors', privileges: 'INSERT,UPDATE' },
        ...[
          'confirmed_by',
          'confirmed_at',
          'status',
          'processed_rows',
          'created_count',
          'updated_count',
          'document_count',
          'stock_line_count',
          'invalid_count',
          'file_deleted_at',
          'completed_at',
          'version',
          'updated_at',
        ].map((c) => ({ col: `product_imports.${c}`, privileges: 'UPDATE' })),
        // S13-03a, migration 0109: encrypted session metrics (no DELETE, no UPDATE of the customer or
        // appointment) and the per-item visibility (no DELETE, no UPDATE of the item key).
        ...insert('customer_clinical_session_metrics', [
          'id',
          'tenant_id',
          'customer_id',
          'appointment_id',
          'recorded_by',
        ]),
        ...['metrics_enc', 'key_version', 'updated_by'].map((c) => ({
          col: `customer_clinical_session_metrics.${c}`,
          privileges: 'INSERT,UPDATE',
        })),
        ...['version', 'updated_at'].map((c) => ({
          col: `customer_clinical_session_metrics.${c}`,
          privileges: 'UPDATE',
        })),
        ...insert('customer_clinical_visibility', [
          'tenant_id',
          'item_kind',
          'item_id',
          'customer_id',
        ]),
        ...['visibility', 'updated_by'].map((c) => ({
          col: `customer_clinical_visibility.${c}`,
          privileges: 'INSERT,UPDATE',
        })),
        { col: 'customer_clinical_visibility.updated_at', privileges: 'UPDATE' },
        // S8-04b, migration 0082: append-only stock movements, no server-stamped created_at.
        ...insert('stock_movements', [
          'appointment_id',
          'counted_quantity',
          'created_by',
          'document_id',
          'entered_quantity',
          'entered_unit',
          'expiry_date',
          'id',
          'kind',
          'line_no',
          'lot_code',
          'pending_issue_id',
          'product_id',
          // S8-05, migration 0084: receipt-line link is insert-only.
          'purchase_order_line_id',
          'quantity',
          'reverses_movement_id',
          'source',
          // S25-01, migration 0114: supplier lot code and unit cost are insert-only column grants.
          'supplier_lot_code',
          'tenant_id',
          'unit_cost_vnd',
          'unit_factor',
          'warehouse_id',
        ]),
        // S6-02a, migration 0066: append-only opt-out history, no created_at.
        ...insert('opt_out_events', [
          'action',
          'actor_user_id',
          'customer_id',
          'id',
          'reason_code',
          'source',
          'source_message_id',
          'source_message_sent_at',
          'tenant_id',
        ]),
        // S4-03b, migration 0056: never revoked_at / released_at, created_at or updated_at.
        // S6-04b, migration 0070: campaign_id at INSERT only.
        ...insert('booking_links', [
          'appointment_id',
          'branch_id',
          'campaign_id',
          'conversation_id',
          'created_by',
          'customer_id',
          'expires_at',
          'id',
          'purpose',
          'tenant_id',
          'token_digest',
        ]),
        ...['booking_links.revoked_at', 'booking_links.updated_at'].map((col) => ({
          col,
          privileges: 'UPDATE',
        })),
        ...insert('appointment_holds', [
          'appointment_id',
          'blocked_until',
          'booking_link_id',
          'branch_id',
          'customer_id',
          'ends_at',
          'expires_at',
          'id',
          'kind',
          'performer_user_id',
          'resource_id',
          'starts_at',
          'tenant_id',
        ]),
        ...['appointment_holds.released_at', 'appointment_holds.updated_at'].map((col) => ({
          col,
          privileges: 'UPDATE',
        })),
        // S3-03a, migration 0044.
        { col: 'customers.address', privileges: 'UPDATE' },
        { col: 'customers.birth_date', privileges: 'UPDATE' },
        { col: 'customers.custom_fields', privileges: 'UPDATE' },
        { col: 'customers.customer_code', privileges: 'UPDATE' },
        { col: 'customers.full_name', privileges: 'UPDATE' },
        { col: 'customers.gender', privileges: 'UPDATE' },
        { col: 'customers.merged_at', privileges: 'UPDATE' },
        { col: 'customers.merged_into_id', privileges: 'UPDATE' },
        { col: 'customers.nickname', privileges: 'UPDATE' },
        { col: 'customers.stage', privileges: 'UPDATE' },
        { col: 'customers.tier', privileges: 'UPDATE' },
        { col: 'customers.version', privileges: 'UPDATE' },
        { col: 'customer_identities.customer_id', privileges: 'UPDATE' },
        { col: 'customer_identities.display_name', privileges: 'UPDATE' },
        { col: 'customer_identities.updated_at', privileges: 'UPDATE' },
        { col: 'conversations.customer_id', privileges: 'UPDATE' },
        ...insert('customer_merges', [
          'actor_user_id',
          'id',
          'kept_customer_id',
          'merged_customer_id',
          'moved',
          'tenant_id',
        ]),
        // S2-04, migration 0033: every column UPDATE grant.
        { col: 'conversation_reads.last_read_at', privileges: 'UPDATE' },
        { col: 'conversation_reads.updated_at', privileges: 'UPDATE' },
        { col: 'conversations.last_inbound_at', privileges: 'UPDATE' },
        { col: 'conversations.last_message_at', privileges: 'UPDATE' },
        { col: 'conversations.last_message_direction', privileges: 'UPDATE' },
        { col: 'conversations.last_message_id', privileges: 'UPDATE' },
        { col: 'conversations.last_message_preview', privileges: 'UPDATE' },
        { col: 'conversations.status', privileges: 'UPDATE' },
        { col: 'conversations.status_at', privileges: 'UPDATE' },
        { col: 'conversations.title', privileges: 'UPDATE' },
        { col: 'conversations.updated_at', privileges: 'UPDATE' },
        { col: 'customers.display_name', privileges: 'UPDATE' },
        { col: 'customers.updated_at', privileges: 'UPDATE' },
        // S2-05b, migration 0035.
        { col: 'message_keys.message_id', privileges: 'UPDATE' },
        { col: 'message_keys.message_sent_at', privileges: 'UPDATE' },
        { col: 'message_keys.pending_recall_at', privileges: 'UPDATE' },
        { col: 'message_keys.updated_at', privileges: 'UPDATE' },
        { col: 'messages.cli_msg_id', privileges: 'UPDATE' },
        { col: 'messages.merged_into_id', privileges: 'UPDATE' },
        { col: 'messages.merged_into_sent_at', privileges: 'UPDATE' },
        { col: 'messages.provider_ts', privileges: 'UPDATE' },
        { col: 'messages.recalled_at', privileges: 'UPDATE' },
        { col: 'messages.send_attempts', privileges: 'UPDATE' },
        { col: 'messages.send_error', privileges: 'UPDATE' },
        { col: 'messages.send_sdk_code', privileges: 'UPDATE' }, // S35-02, migration 0148.
        { col: 'messages.send_status', privileges: 'UPDATE' },
        { col: 'messages.updated_at', privileges: 'UPDATE' },
        { col: 'messages.zalo_msg_id', privileges: 'UPDATE' },
        // No created_at (S0-07a review of #89): always the server's now(), no backdating.
        ...insert('audit_logs', [
          'action',
          'actor_id',
          'actor_kind',
          'after',
          'before',
          'device',
          'id',
          'ip',
          'object_id',
          'object_type',
          'outbox_event_id',
          'request_id',
          'tenant_id',
        ]),
        // No created_at, updated_at or published_at: an event is always inserted pending.
        ...insert('outbox_events', ['event_type', 'id', 'payload', 'payload_version', 'tenant_id']),
        ...rewrap('tenant_encryption_keys', 'wrapped_dek_enc'),
        ...rewrap('tenant_index_keys', 'wrapped_index_key_enc'),
        // Profile/configuration only (S1-04b, 0011): never slug, status, id, tenant_id, created_at.
        ...['name', 'settings', 'updated_at'].map((c) => ({
          col: `tenants.${c}`,
          privileges: 'UPDATE',
        })),
        // The usage counters only (S1-04d, 0013): no quota, plan, date or updated_at.
        ...['used_branches', 'used_users'].map((c) => ({
          col: `subscriptions.${c}`,
          privileges: 'UPDATE',
        })),
        // Profile, status and login metadata (S1-05a, 0014): never id, tenant_id, created_at.
        ...[
          'disabled_at',
          'email',
          'full_name',
          'last_login_at',
          'phone_e164',
          'status',
          'updated_at',
        ].map((c) => ({ col: `users.${c}`, privileges: 'UPDATE' })),
        // The role of an assignment (S1-05c, 0016): never the user, branch or creator.
        ...['role_id', 'updated_at'].map((c) => ({
          col: `user_branch_roles.${c}`,
          privileges: 'UPDATE',
        })),
        // Session activity, idle expiry, revocation; refresh token used marker (S1-06a, 0017).
        ...[
          'idle_expires_at',
          'last_ip',
          'last_seen_at',
          'revoke_reason',
          'revoked_at',
          'updated_at',
        ].map((c) => ({ col: `user_sessions.${c}`, privileges: 'UPDATE' })),
        ...['updated_at', 'used_at'].map((c) => ({
          col: `refresh_tokens.${c}`,
          privileges: 'UPDATE',
        })),
        // Credential links and OTP challenges (S1-06b, 0018): INSERT without consumed_at,
        // created_at, updated_at; UPDATE of the consumed marker (and OTP resend / count) only.
        ...insert('user_credential_tokens', [
          'created_by',
          'expires_at',
          'id',
          'purpose',
          'tenant_id',
          'token_hash',
          'user_id',
        ]),
        ...['consumed_at', 'updated_at'].map((c) => ({
          col: `user_credential_tokens.${c}`,
          privileges: 'UPDATE',
        })),
        ...insert('otp_challenges', ['channel', 'id', 'session_draft_id', 'tenant_id', 'user_id']),
        ...['attempts', 'code_hash', 'expires_at', 'resend_count'].map((c) => ({
          col: `otp_challenges.${c}`,
          privileges: 'INSERT,UPDATE',
        })),
        ...['consumed_at', 'updated_at'].map((c) => ({
          col: `otp_challenges.${c}`,
          privileges: 'UPDATE',
        })),
        // Role name / version and grant scope (S1-05b, 0015): never keys or provenance.
        ...['name', 'updated_at', 'version'].map((c) => ({
          col: `roles.${c}`,
          privileges: 'UPDATE',
        })),
        ...['scope', 'updated_at'].map((c) => ({
          col: `role_permissions.${c}`,
          privileges: 'UPDATE',
        })),
        // Hash and lockout state (S1-05a, 0014): never tenant_id, user_id, created_at, nor
        // password_changed_at (set by a trigger).
        ...['failed_count', 'locked_until', 'lockout_level', 'password_hash', 'updated_at'].map(
          (c) => ({ col: `user_credentials.${c}`, privileges: 'UPDATE' }),
        ),
        // RBAC revision (S1-08c, 0021): the invoker bump and lockRbacRevision insert the tenant's
        // row and touch updated_at; never the revision (a trigger assigns nextval).
        ...insert('rbac_revisions', ['tenant_id']),
        { col: 'rbac_revisions.updated_at', privileges: 'UPDATE' },
      ].sort((x, y) => (x.col < y.col ? -1 : 1)),
    );
  });

  it('tenant_encryption_keys as spa_app: no DELETE, no UPDATE of key_version, rewrap allowed', async () => {
    const own = eq(schema.tenantEncryptionKeys.tenantId, tenantId);
    const remove = withTenant(tenantId, (tx) => tx.delete(schema.tenantEncryptionKeys).where(own));
    expect(await sqlState(remove)).toBe('42501');
    const renumber = withTenant(tenantId, (tx) =>
      tx.update(schema.tenantEncryptionKeys).set({ keyVersion: 2 }).where(own),
    );
    expect(await sqlState(renumber)).toBe('42501');
    // Owner decision 4b: the DEK check value is immutable (no column grant, plus a trigger).
    const refingerprint = withTenant(tenantId, (tx) =>
      tx.update(schema.tenantEncryptionKeys).set({ dekKcv: 'fedcba9876543210' }).where(own),
    );
    expect(await sqlState(refingerprint)).toBe('42501');
    const wrapped = randomBytes(64);
    const rewrapped = await withTenant(tenantId, (tx) =>
      tx
        .update(schema.tenantEncryptionKeys)
        .set({ wrappedDekEnc: wrapped, masterKeyVersion: 2, masterKeyKcv: 'fedcba9876543210' })
        .where(own)
        .returning({ keyVersion: schema.tenantEncryptionKeys.keyVersion }),
    );
    expect(rewrapped).toEqual([{ keyVersion: 1 }]);
    const [row] = await withTenant(tenantId, (tx) =>
      tx.select().from(schema.tenantEncryptionKeys).where(own),
    );
    expect(row!.wrappedDekEnc.equals(wrapped)).toBe(true);
    expect(row!.dekKcv).toBe('abcdef0123456789'); // a rewrap leaves the DEK check value as written
  });

  it('dek_kcv: a trigger rejects any change, for every role (defense in depth over the grant)', async () => {
    const rows = await query(
      `SELECT t.tgname, t.tgenabled, p.proname, p.prosecdef,
              pg_get_triggerdef(t.oid) AS def, pg_get_functiondef(p.oid) AS body
         FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = 'public.tenant_encryption_keys'::regclass AND NOT t.tgisinternal`,
    );
    expect(rows).toHaveLength(1);
    const [trigger] = rows as {
      tgname: string;
      tgenabled: string;
      proname: string;
      prosecdef: boolean;
      def: string;
      body: string;
    }[];
    expect(trigger).toMatchObject({
      tgname: 'dek_kcv_immutable',
      tgenabled: 'O', // fires in normal (origin) replication mode
      proname: 'tenant_encryption_keys_dek_kcv_immutable',
      prosecdef: false,
    });
    expect(trigger!.def).toMatch(/BEFORE UPDATE ON public\.tenant_encryption_keys FOR EACH ROW/);
    expect(trigger!.def).toContain('(new.dek_kcv IS DISTINCT FROM old.dek_kcv)');
    expect(trigger!.body).toMatch(/RAISE EXCEPTION/);
  });

  it('tenant_index_keys: one trigger guards the key identity and the rewrap, for every role', async () => {
    const rows = await query(
      `SELECT t.tgname, t.tgenabled, p.proname, p.prosecdef, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = 'public.tenant_index_keys'::regclass AND NOT t.tgisinternal`,
    );
    // UPDATE only: no DELETE or TRUNCATE trigger, so the owner can still remove a tenant's key.
    expect(rows).toEqual([
      {
        tgname: 'tenant_index_keys_guard_update',
        tgenabled: 'O',
        proname: 'tenant_index_keys_guard_update',
        prosecdef: false,
        def: expect.stringMatching(
          /^CREATE TRIGGER \S+ BEFORE UPDATE ON public\.tenant_index_keys FOR EACH ROW WHEN /,
        ) as unknown,
      },
    ]);
    const def = (rows[0] as { def: string }).def;
    const guarded = ['id', 'tenant_id', 'index_key_kcv', 'created_at'];
    for (const column of [
      ...guarded,
      'master_key_version',
      'wrapped_index_key_enc',
      'master_key_kcv',
    ]) {
      expect(def).toContain(`(new.${column} IS DISTINCT FROM old.${column})`);
    }
    // updated_at alone does not fire the trigger (documented in 0002).
    expect(def).not.toContain('updated_at');
  });

  it('tenant_index_keys as spa_app: only a consistent rewrap; no identity change, DELETE or TRUNCATE', async () => {
    const own = eq(schema.tenantIndexKeys.tenantId, tenantId);
    const [before] = await withTenant(tenantId, (tx) =>
      tx.select().from(schema.tenantIndexKeys).where(own),
    );
    // Thunks, run one at a time: an eagerly created rejected promise would be unhandled meanwhile.
    const attempts = [
      () =>
        withTenant(tenantId, (tx) =>
          tx.update(schema.tenantIndexKeys).set({ indexKeyKcv: 'fedcba9876543210' }).where(own),
        ),
      () =>
        withTenant(tenantId, (tx) =>
          tx.update(schema.tenantIndexKeys).set({ id: uuidv7() }).where(own),
        ),
      () =>
        withTenant(tenantId, (tx) =>
          tx
            .update(schema.tenantIndexKeys)
            .set({ createdAt: new Date(0) })
            .where(own),
        ),
      () => withTenant(tenantId, (tx) => tx.delete(schema.tenantIndexKeys).where(own)),
      () => query('TRUNCATE tenant_index_keys'),
    ];
    for (const attempt of attempts) expect(await sqlState(attempt())).toBe('42501');

    // Inconsistent rewraps (from version 1, kcv 0123456789abcdef): each wrap column must change
    // together with the others, and the master key version must strictly increase.
    const rewrapAttempts: Partial<typeof schema.tenantIndexKeys.$inferInsert>[] = [
      { masterKeyVersion: 2 }, // version only
      { masterKeyKcv: 'fedcba9876543210' }, // kcv only
      { wrappedIndexKeyEnc: randomBytes(64) }, // ciphertext only
      { masterKeyVersion: 2, masterKeyKcv: 'fedcba9876543210' }, // ciphertext unchanged
      { masterKeyVersion: 2, wrappedIndexKeyEnc: randomBytes(64) }, // kcv unchanged
      { wrappedIndexKeyEnc: randomBytes(64), masterKeyKcv: 'fedcba9876543210' }, // same version
    ];
    for (const set of rewrapAttempts) {
      expect(
        await sqlState(
          withTenant(tenantId, (tx) => tx.update(schema.tenantIndexKeys).set(set).where(own)),
        ),
      ).toBe('23514');
    }

    // updated_at alone carries no key material and is allowed.
    const touched = await withTenant(tenantId, (tx) =>
      tx
        .update(schema.tenantIndexKeys)
        .set({ updatedAt: new Date() })
        .where(own)
        .returning({ id: schema.tenantIndexKeys.id }),
    );
    expect(touched).toEqual([{ id: before!.id }]);

    const rewrap = (masterKeyVersion: number, masterKeyKcv: string, wrapped: Buffer) =>
      withTenant(tenantId, (tx) =>
        tx
          .update(schema.tenantIndexKeys)
          .set({
            wrappedIndexKeyEnc: wrapped,
            masterKeyVersion,
            masterKeyKcv,
            updatedAt: new Date(),
          })
          .where(own)
          .returning({ id: schema.tenantIndexKeys.id }),
      );
    const wrapped = randomBytes(64);
    expect(await rewrap(3, 'fedcba9876543210', wrapped)).toEqual([{ id: before!.id }]);
    const [after] = await withTenant(tenantId, (tx) =>
      tx.select().from(schema.tenantIndexKeys).where(own),
    );
    expect(after!.wrappedIndexKeyEnc.equals(wrapped)).toBe(true);
    expect(after).toMatchObject({
      masterKeyVersion: 3,
      masterKeyKcv: 'fedcba9876543210',
      indexKeyKcv: before!.indexKeyKcv, // a rewrap leaves the index key check value as written
      createdAt: before!.createdAt,
    });

    // A full rewrap back to a lower (or the same) master key version is rejected.
    expect(await sqlState(rewrap(2, '0123456789abcdef', randomBytes(64)))).toBe('23514');
    expect(await sqlState(rewrap(3, '0123456789abcdef', randomBytes(64)))).toBe('23514');
    const [unchanged] = await withTenant(tenantId, (tx) =>
      tx.select().from(schema.tenantIndexKeys).where(own),
    );
    expect(unchanged!.wrappedIndexKeyEnc.equals(wrapped)).toBe(true);
    expect(unchanged!.masterKeyVersion).toBe(3);
  });

  it('tenant_index_keys: one key per tenant, tenant-leading keys and composite FK', async () => {
    const rows = await query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.tenant_index_keys'::regclass AND contype IN ('u', 'f')
        ORDER BY conname`,
    );
    expect(rows).toEqual([
      {
        conname: 'tenant_index_keys_tenant_fk',
        def: 'FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)',
      },
      { conname: 'tenant_index_keys_tenant_id_id_key', def: 'UNIQUE (tenant_id, id)' },
      { conname: 'tenant_index_keys_tenant_id_key', def: 'UNIQUE (tenant_id)' },
    ]);
  });

  it('no default privileges grant anything to spa_app or PUBLIC (grants are per table)', async () => {
    // The only default ACL is 010-roles.sh revoking EXECUTE on functions from PUBLIC.
    const rows = await query(
      `SELECT a.defaclrole::regrole::text AS role, a.defaclobjtype AS type,
              CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END AS grantee,
              e.privilege_type AS privilege
         FROM pg_default_acl a, aclexplode(a.defaclacl) e ORDER BY 1, 2, 3, 4`,
    );
    expect(rows).toEqual([
      { role: 'spa_migrator', type: 'f', grantee: 'spa_migrator', privilege: 'EXECUTE' },
    ]);
  });

  it.each(TABLES)('%s: query without tenant context fails on a fresh connection', async (table) => {
    // 42704: unrecognized configuration parameter "app.tenant_id".
    expect(await sqlState(query(`SELECT count(*) FROM ${table}`))).toBe('42704');
  });

  it.each(TABLES)('%s: query fails after a tenant transaction ended', async (table) => {
    await onFreshConnection(async (q) => {
      await q('BEGIN');
      await q("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await q(`SELECT 1 FROM ${table}`);
      await q('COMMIT');
      // After SET LOCAL ends the setting exists but is empty: the uuid cast must fail (22P02).
      expect(await sqlState(q(`SELECT count(*) FROM ${table}`))).toBe('22P02');
      await q('BEGIN');
      await q("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await q('ROLLBACK');
      expect(await sqlState(q(`SELECT count(*) FROM ${table}`))).toBe('22P02');
    });
  });

  it('sees its own rows inside the tenant context', async () => {
    const rows = await withTenant(tenantId, (tx) => tx.select().from(schema.branches));
    expect(rows.map((r) => r.id)).toEqual([branchId]);
  });

  it('generates UUID v7 ids and UTC timestamps in the app defaults', async () => {
    const [branch] = await withTenant(tenantId, (tx) =>
      tx.select().from(schema.branches).where(eq(schema.branches.id, branchId)),
    );
    expect(uuidVersion(branch!.id)).toBe(7);
    expect(branch!.createdAt).toBeInstanceOf(Date);
    expect(branch!.updatedAt.getTime()).toBeGreaterThanOrEqual(branch!.createdAt.getTime());
    const rows = await query(
      `SELECT table_name || '.' || column_name AS col, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1) AND column_name IN ('created_at', 'updated_at')
        ORDER BY 1`,
      [TABLES],
    );
    expect(rows).toEqual(
      [
        'audit_logs.created_at', // append-only: no updated_at
        'branches.created_at',
        'branches.updated_at',
        'outbox_events.created_at',
        'outbox_events.updated_at',
        'tenant_encryption_keys.created_at',
        'tenant_encryption_keys.updated_at',
        'tenant_index_keys.created_at',
        'tenant_index_keys.updated_at',
        'tenants.created_at',
        'tenants.updated_at',
      ].map((col) => ({ col, data_type: 'timestamp with time zone' })),
    );
  });

  it('rejects a tenant whose tenant_id differs from its id (CHECK) as the owner; spa_app and spa_platform hold no INSERT', async () => {
    // spa_app (0009) and spa_platform (0027) hold no INSERT on tenants: both are refused by the ACL
    // first. The CHECK is reached as the table owner, spa_migrator (what provision_tenant runs as).
    const other = uuidv7();
    const asOwner = (id: string, rowTenantId: string) =>
      asOwnerTenant(rowTenantId, (client) =>
        client.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)', [
          id,
          rowTenantId,
          'x',
          freshSlug(),
        ]),
      );
    expect(await sqlState(asOwner(other, tenantId))).toBe('23514');
    const asPlatform = withPlatformTenant(other, (tx) =>
      tx
        .insert(schema.tenants)
        .values({ id: other, tenantId: other, name: 'x', slug: freshSlug() }),
    );
    expect(await sqlState(asPlatform)).toBe('42501');
    const asApp = withTenant(other, (tx) =>
      tx
        .insert(schema.tenants)
        .values({ id: other, tenantId: other, name: 'x', slug: freshSlug() }),
    );
    expect(await sqlState(asApp)).toBe('42501');
  });

  it('rejects a branch of a tenant that does not exist (lock trigger first, 0022)', async () => {
    const missing = uuidv7();
    const insert = withTenant(missing, (tx) =>
      tx.insert(schema.branches).values({ tenantId: missing, name: 'x' }),
    );
    // rbac_revision_lock_current fails closed on a tenant it cannot see (42501) before the
    // composite FK is reached; branches_tenant_fk itself (23503) is asserted in
    // test/db/rbac-revision.test.sql (owner, RLS lifted, an existing tenant's context).
    expect(await sqlState(insert)).toBe('42501');
  });

  it('tenant_encryption_keys: tenant-leading unique keys and composite FK to tenants', async () => {
    const rows = await query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.tenant_encryption_keys'::regclass AND contype IN ('u', 'f')
        ORDER BY conname`,
    );
    expect(rows).toEqual([
      {
        conname: 'tenant_encryption_keys_tenant_fk',
        def: 'FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)',
      },
      { conname: 'tenant_encryption_keys_tenant_id_id_key', def: 'UNIQUE (tenant_id, id)' },
      {
        conname: 'tenant_encryption_keys_tenant_id_key_version_key',
        def: 'UNIQUE (tenant_id, key_version)',
      },
    ]);
  });

  it('rejects writing a row for another tenant (WITH CHECK)', async () => {
    const insert = withTenant(uuidv7(), (tx) =>
      tx.insert(schema.branches).values({ tenantId, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('42501');
  });
});

describe('migration 0061: shift template runtime privileges', () => {
  const insertTemplate = (t: { tenant: string; branch: string; template: string }) =>
    sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name)
        VALUES (${t.template}, ${t.tenant}, ${t.branch}, 'Morning')`;
  const insertSegment = (t: { tenant: string; branch: string; template: string }, position = 1) =>
    sql`INSERT INTO shift_template_segments
          (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
        VALUES (${uuidv7()}, ${t.tenant}, ${t.template}, ${t.branch}, ${position}, '08:00', '12:00')`;
  const fixture = async () => ({
    tenant: await createTestTenant('Shift templates'),
    branch: uuidv7(),
    template: uuidv7(),
  });

  it('isolates tenant rows and only allows spa_app to update template metadata or replace segments', async () => {
    const a = await fixture();
    const b = await fixture();
    await withTenant(b.tenant, async (tx) => {
      await tx.insert(schema.branches).values({ id: b.branch, tenantId: b.tenant, name: 'Branch' });
      await tx.execute(insertTemplate(b));
      await tx.execute(insertSegment(b));
    });
    const rollback = new Error('rollback shift template test');
    try {
      await expect(
        withTenant(a.tenant, async (tx) => {
          await tx
            .insert(schema.branches)
            .values({ id: a.branch, tenantId: a.tenant, name: 'Branch' });
          await tx.execute(insertTemplate(a));
          await tx.execute(insertSegment(a));
          expect((await tx.execute(sql`SELECT id FROM shift_templates`)).rows).toEqual([
            { id: a.template },
          ]);
          const segments = await tx.execute(sql`SELECT template_id FROM shift_template_segments`);
          expect(segments.rows).toEqual([{ template_id: a.template }]);
          for (const statement of [
            insertTemplate({ ...b, template: uuidv7() }),
            insertSegment(b, 2),
            sql`DELETE FROM shift_templates WHERE id = ${a.template}`,
            sql`UPDATE shift_template_segments SET ends_local = '11:00' WHERE template_id = ${a.template}`,
            sql`UPDATE shift_templates SET branch_id = ${b.branch} WHERE id = ${a.template}`,
          ]) {
            await tx.execute(sql`SAVEPOINT shift_template_probe`);
            expect(await sqlState(tx.execute(statement))).toBe('42501');
            await tx.execute(sql`ROLLBACK TO SAVEPOINT shift_template_probe`);
            await tx.execute(sql`RELEASE SAVEPOINT shift_template_probe`);
          }
          const updated = await tx.execute(sql`UPDATE shift_templates
            SET name = 'Renamed', status = 'archived', version = 2, updated_at = now()
            WHERE id = ${a.template} RETURNING name, status, version`);
          expect(updated.rows).toEqual([{ name: 'Renamed', status: 'archived', version: 2 }]);
          const deleted = await tx.execute(sql`DELETE FROM shift_template_segments
            WHERE template_id = ${a.template} RETURNING template_id`);
          expect(deleted.rows).toEqual([{ template_id: a.template }]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await asOwnerTenant(b.tenant, async (client) => {
        await client.query('DELETE FROM shift_template_segments WHERE template_id = $1', [
          b.template,
        ]);
        await client.query('DELETE FROM shift_templates WHERE id = $1', [b.template]);
        await client.query('DELETE FROM branches WHERE id = $1', [b.branch]);
      });
    }
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert either table',
    async (role) => {
      const statements = [
        'SELECT id FROM shift_templates',
        'SELECT id FROM shift_template_segments',
        `INSERT INTO shift_templates (id, tenant_id, branch_id, name)
       VALUES (gen_random_uuid(), $1, gen_random_uuid(), 'Restricted')`,
        `INSERT INTO shift_template_segments (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
       VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), 1, '08:00', '12:00')`,
      ];
      const tenant = uuidv7();
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        // Give each statement a local tenant context and roll it back even if it unexpectedly works.
        for (const statement of statements) {
          await q('BEGIN');
          try {
            await q("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
            expect(await sqlState(q(statement, statement.includes('$1') ? [tenant] : []))).toBe(
              '42501',
            );
          } finally {
            await q('ROLLBACK');
          }
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migration 0062: shift runtime privileges', () => {
  const fixture = async () => ({
    tenant: await createTestTenant('Shifts'),
    branch: uuidv7(),
    user: uuidv7(),
    shift: uuidv7(),
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const insertShift = (t: Fixture, id = t.shift) => sql`INSERT INTO shifts
    (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by)
    VALUES (${id}, ${t.tenant}, ${t.branch}, ${t.user}, '2026-11-20',
      '2026-11-20 01:00Z', '2026-11-20 05:00Z', ${t.user})`;
  const seed = async (tx: Tx, t: Fixture) => {
    await tx.insert(schema.branches).values({ id: t.branch, tenantId: t.tenant, name: 'Branch' });
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${t.tenant}, 'Performer', 'performer@spa.vn')`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.user})`);
    await tx.execute(insertShift(t));
  };

  it('isolates shifts and allows spa_app to edit only shift times, version and updated_at', async () => {
    const a = await fixture();
    const b = await fixture();
    await withTenant(b.tenant, (tx) => seed(tx, b));
    const rollback = new Error('rollback shifts test');
    try {
      await expect(
        withTenant(a.tenant, async (tx) => {
          await seed(tx, a);
          expect((await tx.execute(sql`SELECT id FROM shifts`)).rows).toEqual([{ id: a.shift }]);
          for (const [statement, code] of [
            [insertShift(b, uuidv7()), '42501'],
            [sql`UPDATE shifts SET work_date = work_date WHERE id = ${a.shift}`, '42501'],
            [sql`UPDATE shifts SET user_id = user_id WHERE id = ${a.shift}`, '42501'],
            [sql`UPDATE shifts SET branch_id = branch_id WHERE id = ${a.shift}`, '42501'],
            [sql`UPDATE shifts SET template_id = NULL WHERE id = ${a.shift}`, '42501'],
            [sql`UPDATE shifts SET ends_at = '2026-11-20 17:00Z' WHERE id = ${a.shift}`, '23514'],
            [sql`DELETE FROM branch_booking_settings WHERE branch_id = ${a.branch}`, '42501'],
            [sql`TRUNCATE branch_booking_settings`, '42501'],
          ] as const) {
            await tx.execute(sql`SAVEPOINT shift_probe`);
            expect(await sqlState(tx.execute(statement))).toBe(code);
            await tx.execute(sql`ROLLBACK TO SAVEPOINT shift_probe`);
            await tx.execute(sql`RELEASE SAVEPOINT shift_probe`);
          }
          const updated = await tx.execute(sql`UPDATE shifts SET starts_at = '2026-11-20 01:05Z',
            ends_at = '2026-11-20 05:05Z', version = version + 1, updated_at = now()
            WHERE id = ${a.shift} RETURNING id, version`);
          expect(updated.rows).toEqual([{ id: a.shift, version: 2 }]);
          const deleted = await tx.execute(
            sql`DELETE FROM shifts WHERE id = ${a.shift} RETURNING id`,
          );
          expect(deleted.rows).toEqual([{ id: a.shift }]);

          const settings = await tx.execute(
            sql`INSERT INTO branch_booking_settings (tenant_id, branch_id)
                VALUES (${a.tenant}, ${a.branch}) RETURNING use_shifts`,
          );
          expect(settings.rows).toEqual([{ use_shifts: false }]);
          const enabled = await tx.execute(sql`UPDATE branch_booking_settings SET use_shifts = true
            WHERE branch_id = ${a.branch} RETURNING use_shifts`);
          expect(enabled.rows).toEqual([{ use_shifts: true }]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await asOwnerTenant(b.tenant, async (client) => {
        await client.query('DELETE FROM shifts WHERE id = $1', [b.shift]);
        await client.query('DELETE FROM branch_performers WHERE user_id = $1', [b.user]);
        await client.query('DELETE FROM users WHERE id = $1', [b.user]);
        await client.query('DELETE FROM branches WHERE id = $1', [b.branch]);
      });
    }
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert shifts',
    async (role) => {
      const insert = `INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by)
        VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), '2026-11-20',
          '2026-11-20 01:00Z', '2026-11-20 05:00Z', gen_random_uuid())`;
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          const tenant = uuidv7();
          await q("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
          await q('SAVEPOINT shift_probe');
          expect(await sqlState(q('SELECT id FROM shifts'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT shift_probe');
          expect(await sqlState(q(insert, [tenant]))).toBe('42501');
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migration 0064: reminder and acknowledgement runtime privileges', () => {
  const fixture = async () => ({
    tenant: await createTestTenant('Appointment reminders'),
    branch: uuidv7(),
    user: uuidv7(),
    customer: uuidv7(),
    service: uuidv7(),
    appointment: uuidv7(),
    reminder: uuidv7(),
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const insertReminder = (t: Fixture, id = t.reminder) => sql`INSERT INTO appointment_reminders
    (id, tenant_id, branch_id, appointment_id, kind, starts_at, due_at)
    VALUES (${id}, ${t.tenant}, ${t.branch}, ${t.appointment}, 'reminder_24h', '2030-01-07 03:00Z', '2030-01-06 03:00Z')`;
  const seed = async (tx: Tx, t: Fixture) => {
    await tx.insert(schema.branches).values({ id: t.branch, tenantId: t.tenant, name: 'Branch' });
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${t.tenant}, 'Performer', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${t.customer}, ${t.tenant}, 'manual')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${t.service}, ${t.tenant}, 'Massage', 60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.service})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.user})`);
    await tx.execute(sql`INSERT INTO appointments
      (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at,
       ends_at, blocked_until, status, source, created_by)
      VALUES (${t.appointment}, ${t.tenant}, ${t.customer}, ${t.branch}, ${t.service}, ${t.user},
        '2030-01-07 03:00Z', '2030-01-07 04:00Z', '2030-01-07 04:00Z', 'confirmed', 'staff', ${t.user})`);
    await tx.execute(insertReminder(t));
  };

  it('isolates reminders and lets spa_app update delivery metadata and a complete acknowledgement', async () => {
    const a = await fixture();
    const b = await fixture();
    await withTenant(b.tenant, (tx) => seed(tx, b));
    const rollback = new Error('rollback appointment reminder test');
    try {
      await expect(
        withTenant(a.tenant, async (tx) => {
          await seed(tx, a);
          expect((await tx.execute(sql`SELECT id FROM appointment_reminders`)).rows).toEqual([
            { id: a.reminder },
          ]);
          const ack = () =>
            tx.execute(sql`SELECT performer_ack_at IS NULL AS at_null,
            performer_ack_by FROM appointments WHERE id = ${a.appointment}`);
          expect((await ack()).rows).toEqual([{ at_null: true, performer_ack_by: null }]);

          const deny = async (statement: ReturnType<typeof sql>, code: string) => {
            await tx.execute(sql`SAVEPOINT reminder_probe`);
            const state = await sqlState(tx.execute(statement));
            await tx.execute(sql`ROLLBACK TO SAVEPOINT reminder_probe`);
            await tx.execute(sql`RELEASE SAVEPOINT reminder_probe`);
            expect(state).toBe(code);
          };
          await deny(insertReminder(b, uuidv7()), '42501');
          for (const column of ['appointment_id', 'kind', 'starts_at', 'due_at', 'branch_id']) {
            const key = sql.identifier(column);
            await deny(
              sql`UPDATE appointment_reminders SET ${key} = ${key} WHERE id = ${a.reminder}`,
              '42501',
            );
          }
          await deny(sql`DELETE FROM appointment_reminders WHERE id = ${a.reminder}`, '42501');
          await deny(
            sql`UPDATE appointments SET performer_ack_at = now() WHERE id = ${a.appointment}`,
            '23514',
          );
          await deny(
            sql`UPDATE appointments SET performer_ack_by = ${a.user} WHERE id = ${a.appointment}`,
            '23514',
          );
          for (const user of [b.user, uuidv7()]) {
            await deny(
              sql`UPDATE appointments SET performer_ack_at = now(), performer_ack_by = ${user}
              WHERE id = ${a.appointment}`,
              '23503',
            );
          }

          const outboundId = uuidv7();
          const delivery = await tx.execute(sql`UPDATE appointment_reminders
            SET status = 'sent', reason_code = NULL, sent_at = now(), outbound_message_id = ${outboundId}, updated_at = now()
            WHERE id = ${a.reminder}
            RETURNING status, reason_code, sent_at = now() AS sent_now, outbound_message_id, updated_at = now() AS updated_now`);
          expect(delivery.rows).toEqual([
            {
              status: 'sent',
              reason_code: null,
              sent_now: true,
              outbound_message_id: outboundId,
              updated_now: true,
            },
          ]);
          await tx.execute(sql`UPDATE appointments SET performer_ack_at = now(), performer_ack_by = ${a.user}
            WHERE id = ${a.appointment}`);
          expect((await ack()).rows).toEqual([{ at_null: false, performer_ack_by: a.user }]);
          await tx.execute(sql`UPDATE appointments SET performer_ack_at = NULL, performer_ack_by = NULL
            WHERE id = ${a.appointment}`);
          expect((await ack()).rows).toEqual([{ at_null: true, performer_ack_by: null }]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await asOwnerTenant(b.tenant, async (client) => {
        await client.query('DELETE FROM appointment_reminders WHERE id = $1', [b.reminder]);
        await client.query('DELETE FROM appointments WHERE id = $1', [b.appointment]);
        await client.query('DELETE FROM branch_performers WHERE user_id = $1', [b.user]);
        await client.query('DELETE FROM branch_services WHERE service_id = $1', [b.service]);
        await client.query('DELETE FROM services WHERE id = $1', [b.service]);
        await client.query('DELETE FROM customers WHERE id = $1', [b.customer]);
        await client.query('DELETE FROM users WHERE id = $1', [b.user]);
        await client.query('DELETE FROM branches WHERE id = $1', [b.branch]);
      });
    }
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert appointment reminders',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          await q("SELECT set_config('app.tenant_id', $1, true)", [uuidv7()]);
          await q('SAVEPOINT reminder_probe');
          expect(await sqlState(q('SELECT * FROM appointment_reminders'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT reminder_probe');
          expect(await sqlState(q('INSERT INTO appointment_reminders DEFAULT VALUES'))).toBe(
            '42501',
          );
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migration 0067: segments and campaigns runtime privileges', () => {
  const ids = () => ({
    branch: uuidv7(),
    otherBranch: uuidv7(),
    user: uuidv7(),
    account: uuidv7(),
    otherAccount: uuidv7(),
    segment: uuidv7(),
    campaign: uuidv7(),
  });
  type Ids = ReturnType<typeof ids>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const useTenant = (tx: Tx, tenant: string) =>
    tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
  const insertCampaign = (
    tenant: string,
    t: { branch: string; account: string; segment: string; user: string },
    id = uuidv7(),
  ) => sql`INSERT INTO campaigns
    (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
    VALUES (${id}, ${tenant}, ${t.branch}, ${t.account}, 'Campaign', ${t.segment}, 'Hello', ${t.user})`;
  // Seeds one tenant inside the caller's transaction (switching app.tenant_id), never committed.
  const seed = async (tx: Tx, tenant: string, t: Ids) => {
    await useTenant(tx, tenant);
    await tx.insert(schema.branches).values([
      { id: t.branch, tenantId: tenant, name: 'Branch' },
      { id: t.otherBranch, tenantId: tenant, name: 'Other branch' },
    ]);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${tenant}, 'Marketer', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
      VALUES (${t.account}, ${tenant}, ${t.branch}, 'zalo_personal', ${t.user}),
        (${t.otherAccount}, ${tenant}, ${t.otherBranch}, 'zalo_personal', ${t.user})`);
    await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${t.segment}, ${tenant}, ${t.branch}, 'VIP', '{"tags":[]}', 1, ${t.user})`);
    await tx.execute(insertCampaign(tenant, t, t.campaign));
  };

  it('isolates rows, keeps the campaign identity and lets spa_app move a campaign forward', async () => {
    const tenantA = await createTestTenant('Campaigns A');
    const tenantB = await createTestTenant('Campaigns B');
    const a = ids();
    const b = ids();
    const rollback = new Error('rollback campaigns test');
    await expect(
      withTenant(tenantA, async (tx) => {
        await seed(tx, tenantB, b);
        await seed(tx, tenantA, a);
        expect((await tx.execute(sql`SELECT id FROM segments`)).rows).toEqual([{ id: a.segment }]);
        expect((await tx.execute(sql`SELECT id FROM campaigns`)).rows).toEqual([
          { id: a.campaign },
        ]);

        const deny = async (statement: ReturnType<typeof sql>, code: string) => {
          await tx.execute(sql`SAVEPOINT campaign_probe`);
          const state = await sqlState(tx.execute(statement));
          await tx.execute(sql`ROLLBACK TO SAVEPOINT campaign_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT campaign_probe`);
          expect(state).toBe(code);
        };
        // WITH CHECK: a row of another tenant cannot be written from tenant A.
        await deny(insertCampaign(tenantB, b), '42501');
        // S15-08a (M11): the primary account may belong to another branch of the tenant (the
        // creator's campaign.create scope is checked in the service); only the tenant must match.
        // Account, segment or user of another tenant.
        await deny(insertCampaign(tenantA, { ...a, account: b.account }), '23503');
        await deny(insertCampaign(tenantA, { ...a, segment: b.segment }), '23503');
        await deny(insertCampaign(tenantA, { ...a, user: b.user }), '23503');
        await deny(
          sql`INSERT INTO segments (id, tenant_id, name, filter, filter_version, created_by)
            VALUES (${uuidv7()}, ${tenantA}, 'Spa-wide', '{}', 1, ${b.user})`,
          '23503',
        );
        await deny(
          sql`INSERT INTO campaigns
            (id, tenant_id, branch_id, channel_account_id, kind, name, segment_id, template, created_by)
            VALUES (${uuidv7()}, ${tenantA}, ${a.branch}, ${a.account}, 'drip', 'Drip', ${a.segment}, 'Hi', ${a.user})`,
          '23514',
        );
        for (const column of [
          'branch_id',
          'channel_account_id',
          'kind',
          'created_by',
          'tenant_id',
        ]) {
          const key = sql.identifier(column);
          await deny(sql`UPDATE campaigns SET ${key} = ${key} WHERE id = ${a.campaign}`, '42501');
        }
        for (const column of ['branch_id', 'created_by', 'tenant_id']) {
          const key = sql.identifier(column);
          await deny(sql`UPDATE segments SET ${key} = ${key} WHERE id = ${a.segment}`, '42501');
        }
        await deny(sql`DELETE FROM campaigns WHERE id = ${a.campaign}`, '42501');
        await deny(sql`DELETE FROM segments WHERE id = ${a.segment}`, '42501');
        await deny(sql`TRUNCATE campaigns`, '42501');
        await deny(sql`TRUNCATE segments`, '42501');

        const scheduled = await tx.execute(sql`UPDATE campaigns
          SET status = 'scheduled', starts_at = '2030-01-07 03:00Z', filter_snapshot = '{"tags":[]}',
            filter_version = 1, rules_snapshot = '{}', approved_by = ${a.user}, approved_at = now(),
            version = version + 1, updated_at = now()
          WHERE id = ${a.campaign} AND version = 1
          RETURNING status, version`);
        expect(scheduled.rows).toEqual([{ status: 'scheduled', version: 2 }]);
        const paused = await tx.execute(sql`UPDATE campaigns
          SET status = 'paused', pause_reason = 'manual', paused_by = ${a.user}, paused_at = now(),
            edited_since_approval = true, version = version + 1, updated_at = now()
          WHERE id = ${a.campaign} AND version = 2
          RETURNING status, pause_reason, edited_since_approval`);
        expect(paused.rows).toEqual([
          { status: 'paused', pause_reason: 'manual', edited_since_approval: true },
        ]);
        const archived = await tx.execute(sql`UPDATE segments
          SET status = 'archived', archived_at = now(), version = version + 1, updated_at = now()
          WHERE id = ${a.segment} RETURNING status`);
        expect(archived.rows).toEqual([{ status: 'archived' }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('fails without a tenant context on a fresh connection', async () => {
    await onFreshConnection(async (q) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      expect(await sqlState(q('SELECT count(*) FROM segments'))).toBe('42704');
      expect(await sqlState(q('SELECT count(*) FROM campaigns'))).toBe('42704');
    });
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert segments and campaigns',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          await q("SELECT set_config('app.tenant_id', $1, true)", [uuidv7()]);
          for (const table of ['segments', 'campaigns']) {
            await q('SAVEPOINT campaign_probe');
            expect(await sqlState(q(`SELECT * FROM ${table}`))).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT campaign_probe');
            expect(await sqlState(q(`INSERT INTO ${table} DEFAULT VALUES`))).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT campaign_probe');
          }
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migrations 0075 / 0076: campaign enrollment runtime privileges', () => {
  const fixture = async (label: string) => ({
    tenant: await createTestTenant(label),
    branch: uuidv7(),
    user: uuidv7(),
    account: uuidv7(),
    campaign: uuidv7(),
    customer: uuidv7(),
    service: uuidv7(),
    appointment: uuidv7(),
    enrollment: uuidv7(),
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const seed = async (tx: Tx, t: Fixture) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${t.tenant}, true)`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${t.branch}, ${t.tenant}, 'Enrollment branch')`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${t.tenant}, 'Enrollment user', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${t.customer}, ${t.tenant}, 'manual')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${t.service}, ${t.tenant}, 'Massage', 60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.service})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.user})`);
    await tx.execute(sql`INSERT INTO appointments
      (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
       starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${t.appointment}, ${t.tenant}, ${t.customer}, ${t.branch}, ${t.service}, ${t.user},
        '2030-01-07 03:00Z', '2030-01-07 04:00Z', '2030-01-07 04:00Z', 'pending', 'staff', ${t.user})`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
      VALUES (${t.account}, ${t.tenant}, ${t.branch}, 'zalo_personal', ${t.user})`);
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, name, kind, trigger, steps, created_by)
      VALUES (${t.campaign}, ${t.tenant}, ${t.branch}, ${t.account}, 'Continuous', 'event',
        '{"type":"new_customer"}', '[{"delayDays":0,"template":"Hello"}]', ${t.user})`);
  };
  const insertEnrollment = (t: Pick<Fixture, 'tenant' | 'campaign' | 'customer'>, id = uuidv7()) =>
    sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at)
      VALUES (${id}, ${t.tenant}, ${t.campaign}, ${t.customer}, 'customer', 'new_customer', '2030-01-07 03:00Z')
      RETURNING id, status, stop_reason, current_step, ended_at, version`;

  it('isolates tenant rows, enforces composite FKs and limits spa_app updates to enrollment state', async () => {
    const a = await fixture('Enrollments A');
    const b = await fixture('Enrollments B');
    const rollback = new Error('rollback enrollment runtime probe');
    await expect(
      withTenant(a.tenant, async (tx) => {
        expect((await tx.execute(sql`SELECT current_user AS who`)).rows).toEqual([
          { who: 'spa_app' },
        ]);
        await seed(tx, b);
        await tx.execute(insertEnrollment(b, b.enrollment));
        await seed(tx, a);
        expect((await tx.execute(insertEnrollment(a, a.enrollment))).rows).toEqual([
          {
            id: a.enrollment,
            status: 'active',
            stop_reason: null,
            current_step: 1,
            ended_at: null,
            version: 1,
          },
        ]);
        expect((await tx.execute(sql`SELECT id FROM campaign_enrollments`)).rows).toEqual([
          { id: a.enrollment },
        ]);
        expect(
          (await tx.execute(sql`SELECT id FROM campaign_enrollments WHERE id = ${b.enrollment}`))
            .rows,
        ).toEqual([]);
        expect(
          (
            await tx.execute(sql`UPDATE campaign_enrollments SET current_step = 5
              WHERE id = ${b.enrollment} RETURNING id`)
          ).rows,
        ).toEqual([]);

        const deny = async (statement: ReturnType<typeof sql>, code: string) => {
          await tx.execute(sql`SAVEPOINT enrollment_probe`);
          expect(await sqlState(tx.execute(statement))).toBe(code);
          await tx.execute(sql`ROLLBACK TO SAVEPOINT enrollment_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT enrollment_probe`);
        };
        await deny(insertEnrollment(b), '42501');
        await deny(insertEnrollment({ ...a, campaign: b.campaign }), '23503');
        await deny(insertEnrollment({ ...a, customer: b.customer }), '23503');
        // A fresh customer keeps the valid customer/appointment_completed pair unique, so the
        // appointment FK failure cannot be masked by the source/trigger check or source key.
        const appointmentCustomer = uuidv7();
        await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
          VALUES (${appointmentCustomer}, ${a.tenant}, 'manual')`);
        await deny(
          sql`INSERT INTO campaign_enrollments
            (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, appointment_id, anchor_at)
            VALUES (${uuidv7()}, ${a.tenant}, ${a.campaign}, ${appointmentCustomer}, 'customer',
              'appointment_completed', ${b.appointment}, '2030-01-07 03:00Z')`,
          '23503',
        );
        for (const [source, trigger] of [
          ['customer', 'birthday'],
          ['birthday:2030', 'new_customer'],
        ]) {
          await deny(
            sql`INSERT INTO campaign_enrollments
              (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at)
              VALUES (${uuidv7()}, ${a.tenant}, ${a.campaign}, ${appointmentCustomer},
                ${source}, ${trigger}, '2030-01-07 03:00Z')`,
            '23514',
          );
        }
        for (const column of [
          'id',
          'tenant_id',
          'campaign_id',
          'customer_id',
          'source_key',
          'trigger_type',
          'appointment_id',
          'anchor_at',
          'created_at',
        ]) {
          const key = sql.identifier(column);
          await deny(
            sql`UPDATE campaign_enrollments SET ${key} = ${key} WHERE id = ${a.enrollment}`,
            '42501',
          );
        }
        await deny(sql`DELETE FROM campaign_enrollments WHERE id = ${a.enrollment}`, '42501');
        await deny(sql`TRUNCATE campaign_enrollments`, '42501');

        expect(
          (
            await tx.execute(sql`UPDATE campaign_enrollments
              SET current_step = 5, version = version + 1, updated_at = '2030-01-07 04:00Z'
              WHERE id = ${a.enrollment} AND version = 1
              RETURNING current_step, version, updated_at = '2030-01-07 04:00Z'::timestamptz AS touched`)
          ).rows,
        ).toEqual([{ current_step: 5, version: 2, touched: true }]);
        expect(
          (
            await tx.execute(sql`UPDATE campaign_enrollments
              SET status = 'stopped', stop_reason = 'replied', ended_at = '2030-01-07 04:00Z',
                version = version + 1, updated_at = now()
              WHERE id = ${a.enrollment} AND version = 2
              RETURNING status, stop_reason, ended_at IS NOT NULL AS ended, version`)
          ).rows,
        ).toEqual([{ status: 'stopped', stop_reason: 'replied', ended: true, version: 3 }]);
        await tx.execute(sql`SELECT set_config('app.tenant_id', ${b.tenant}, true)`);
        expect(
          (
            await tx.execute(sql`SELECT current_step, version FROM campaign_enrollments
              WHERE id = ${b.enrollment}`)
          ).rows,
        ).toEqual([{ current_step: 1, version: 1 }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('fails closed without a tenant context on a fresh spa_app connection', async () => {
    await onFreshConnection(async (q) => {
      expect(await q('SELECT current_user AS who')).toEqual([{ who: 'spa_app' }]);
      // INSERT forces WITH CHECK evaluation even when this new table is still empty.
      expect(
        await sqlState(
          q(
            `INSERT INTO campaign_enrollments
              (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at)
              VALUES ($1, $2, $3, $4, 'customer', 'new_customer', now())`,
            [uuidv7(), uuidv7(), uuidv7(), uuidv7()],
          ),
        ),
      ).toBe('42704');
    });
  });

  it('spa_platform cannot select or insert campaign enrollments with a tenant context', async () => {
    await withPlatformTenant(uuidv7(), async (tx) => {
      expect((await tx.execute(sql`SELECT current_user AS who`)).rows).toEqual([
        { who: 'spa_platform' },
      ]);
      await tx.execute(sql`SAVEPOINT enrollment_platform_probe`);
      expect(await sqlState(tx.execute(sql`SELECT * FROM campaign_enrollments`))).toBe('42501');
      await tx.execute(sql`ROLLBACK TO SAVEPOINT enrollment_platform_probe`);
      expect(await sqlState(tx.execute(sql`INSERT INTO campaign_enrollments DEFAULT VALUES`))).toBe(
        '42501',
      );
      await tx.execute(sql`ROLLBACK TO SAVEPOINT enrollment_platform_probe`);
      await tx.execute(sql`RELEASE SAVEPOINT enrollment_platform_probe`);
    });
  });

  it.each(['spa_gateway', 'spa_relay'])(
    '%s cannot select or insert campaign enrollments',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          await q("SELECT set_config('app.tenant_id', $1, true)", [uuidv7()]);
          await q('SAVEPOINT enrollment_role_probe');
          expect(await sqlState(q('SELECT * FROM campaign_enrollments'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT enrollment_role_probe');
          expect(await sqlState(q('INSERT INTO campaign_enrollments DEFAULT VALUES'))).toBe(
            '42501',
          );
          await q('ROLLBACK TO SAVEPOINT enrollment_role_probe');
          await q('RELEASE SAVEPOINT enrollment_role_probe');
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migration 0068: campaign status history', () => {
  const ids = () => ({
    branch: uuidv7(),
    user: uuidv7(),
    account: uuidv7(),
    segment: uuidv7(),
    campaign: uuidv7(),
  });
  type Ids = ReturnType<typeof ids>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const useTenant = (tx: Tx, tenant: string) =>
    tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
  // Seeds one tenant with one campaign inside the caller's transaction, never committed.
  const seed = async (tx: Tx, tenant: string, t: Ids) => {
    await useTenant(tx, tenant);
    await tx.insert(schema.branches).values({ id: t.branch, tenantId: tenant, name: 'Branch' });
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${tenant}, 'Marketer', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
      VALUES (${t.account}, ${tenant}, ${t.branch}, 'zalo_personal', ${t.user})`);
    await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${t.segment}, ${tenant}, ${t.branch}, 'VIP', '{"tags":[]}', 1, ${t.user})`);
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
      VALUES (${t.campaign}, ${tenant}, ${t.branch}, ${t.account}, 'Campaign', ${t.segment}, 'Hello', ${t.user})`);
  };
  const history = (
    tenant: string,
    campaign: string,
    to: string,
    opts: { from?: string | null; actor?: string | null; reason?: string | null; id?: string } = {},
  ) => sql`INSERT INTO campaign_status_history
    (id, tenant_id, campaign_id, from_status, to_status, actor_user_id, reason_code)
    VALUES (${opts.id ?? uuidv7()}, ${tenant}, ${campaign}, ${opts.from ?? null}, ${to},
      ${opts.actor ?? null}, ${opts.reason ?? null})`;

  it('appends rows per tenant, rejects bad references and codes, and never changes a row', async () => {
    const tenantA = await createTestTenant('Campaign history A');
    const tenantB = await createTestTenant('Campaign history B');
    const a = ids();
    const b = ids();
    const rollback = new Error('rollback campaign history test');
    await expect(
      withTenant(tenantA, async (tx) => {
        await seed(tx, tenantB, b);
        await tx.execute(history(tenantB, b.campaign, 'draft'));
        await seed(tx, tenantA, a);

        // Empty history for a new campaign.
        expect(
          (
            await tx.execute(
              sql`SELECT id FROM campaign_status_history WHERE campaign_id = ${a.campaign}`,
            )
          ).rows,
        ).toEqual([]);

        // Creation row: from_status NULL, actor NULL = system; created_at is server-stamped.
        const first = uuidv7();
        const second = uuidv7();
        const created = await tx.execute(sql`${history(tenantA, a.campaign, 'draft', { id: first })}
          RETURNING created_at`);
        expect(created.rows[0]?.created_at).toEqual(expect.any(String));
        await tx.execute(
          history(tenantA, a.campaign, 'pending_approval', {
            id: second,
            from: 'draft',
            actor: a.user,
            reason: 'edited',
          }),
        );
        const ordered = await tx.execute(sql`SELECT id, from_status, to_status, actor_user_id
          FROM campaign_status_history WHERE campaign_id = ${a.campaign} ORDER BY created_at, id`);
        expect(ordered.rows).toEqual([
          { id: first, from_status: null, to_status: 'draft', actor_user_id: null },
          {
            id: second,
            from_status: 'draft',
            to_status: 'pending_approval',
            actor_user_id: a.user,
          },
        ]);
        // RLS: tenant A sees only its own rows.
        expect(
          (await tx.execute(sql`SELECT DISTINCT tenant_id FROM campaign_status_history`)).rows,
        ).toEqual([{ tenant_id: tenantA }]);

        const deny = async (statement: ReturnType<typeof sql>, code: string) => {
          await tx.execute(sql`SAVEPOINT history_probe`);
          const state = await sqlState(tx.execute(statement));
          await tx.execute(sql`ROLLBACK TO SAVEPOINT history_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT history_probe`);
          expect(state).toBe(code);
        };
        // WITH CHECK: a row of another tenant cannot be written from tenant A.
        await deny(history(tenantB, b.campaign, 'draft'), '42501');
        // Campaign or actor of another tenant.
        await deny(history(tenantA, b.campaign, 'draft'), '23503');
        await deny(history(tenantA, a.campaign, 'draft', { actor: b.user }), '23503');
        // Codes outside the nine statuses or the shared reason_code regex.
        await deny(history(tenantA, a.campaign, 'bogus'), '23514');
        await deny(history(tenantA, a.campaign, 'draft', { from: 'bogus' }), '23514');
        await deny(history(tenantA, a.campaign, 'paused', { reason: 'Bad Code' }), '23514');
        // created_at is not insertable; no UPDATE, DELETE or TRUNCATE for spa_app.
        await deny(
          sql`INSERT INTO campaign_status_history (id, tenant_id, campaign_id, to_status, created_at)
            VALUES (${uuidv7()}, ${tenantA}, ${a.campaign}, 'draft', now())`,
          '42501',
        );
        await deny(
          sql`UPDATE campaign_status_history SET to_status = 'running' WHERE id = ${first}`,
          '42501',
        );
        await deny(sql`DELETE FROM campaign_status_history WHERE id = ${first}`, '42501');
        await deny(sql`TRUNCATE campaign_status_history`, '42501');
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('fails without a tenant context on a fresh connection', async () => {
    await onFreshConnection(async (q) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      expect(await sqlState(q('SELECT count(*) FROM campaign_status_history'))).toBe('42704');
    });
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert campaign status history',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          const tenant = uuidv7();
          await q("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
          await q('SAVEPOINT history_role_probe');
          expect(await sqlState(q('SELECT * FROM campaign_status_history'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT history_role_probe');
          expect(
            await sqlState(
              q(
                `INSERT INTO campaign_status_history (id, tenant_id, campaign_id, to_status)
                  VALUES ($1, $2, $3, 'draft')`,
                [uuidv7(), tenant, uuidv7()],
              ),
            ),
          ).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT history_role_probe');
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migrations 0069 / 0076 / 0077: campaign recipients runtime privileges', () => {
  const ids = () => ({
    branch: uuidv7(),
    user: uuidv7(),
    account: uuidv7(),
    segment: uuidv7(),
    campaign: uuidv7(),
    customer: uuidv7(),
    conversation: uuidv7(),
    recipient: uuidv7(),
  });
  type Ids = ReturnType<typeof ids>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  // Seeds one tenant with a campaign, a customer and its 1-1 conversation on the sending
  // account, inside the caller's transaction (never committed).
  const seed = async (tx: Tx, tenant: string, t: Ids) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
    await tx
      .insert(schema.branches)
      .values([{ id: t.branch, tenantId: tenant, name: `Branch ${t.branch}` }]);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${tenant}, 'Marketer', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
      VALUES (${t.account}, ${tenant}, ${t.branch}, 'zalo_personal', ${t.user})`);
    await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${t.segment}, ${tenant}, ${t.branch}, 'VIP', '{"tags":[]}', 1, ${t.user})`);
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
      VALUES (${t.campaign}, ${tenant}, ${t.branch}, ${t.account}, 'Campaign', ${t.segment}, 'Hello', ${t.user})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${t.customer}, ${tenant}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations
      (id, tenant_id, channel_account_id, branch_id, thread_type, thread_id, customer_id, status_at, last_message_at)
      VALUES (${t.conversation}, ${tenant}, ${t.account}, ${t.branch}, 'user', ${`thread-${t.customer}`}, ${t.customer}, now(), now())`);
  };

  it('lets spa_app attach a same-account conversation and record a sent reply, with fixed recipient identity', async () => {
    const tenant = await createTestTenant('Campaign recipients');
    const t = ids();
    const rollback = new Error('rollback campaign recipients test');
    await expect(
      withTenant(tenant, async (tx) => {
        await seed(tx, tenant, t);
        const deny = async (statement: ReturnType<typeof sql>, code: string) => {
          await tx.execute(sql`SAVEPOINT recipient_probe`);
          const state = await sqlState(tx.execute(statement));
          await tx.execute(sql`ROLLBACK TO SAVEPOINT recipient_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT recipient_probe`);
          expect(state).toBe(code);
        };
        await tx.execute(sql`INSERT INTO campaign_recipients
          (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id)
          VALUES (${t.recipient}, ${tenant}, ${t.campaign}, ${t.account}, ${t.customer}, ${t.conversation})`);
        await deny(
          sql`INSERT INTO campaign_recipients
            (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id)
            VALUES (${uuidv7()}, ${tenant}, ${t.campaign}, ${t.account}, ${t.customer}, ${t.conversation})
            ON CONFLICT (tenant_id, campaign_id, customer_id)
            DO UPDATE SET updated_at = clock_timestamp() RETURNING id`,
          '42P10',
        );
        const retry = await tx.execute(sql`INSERT INTO campaign_recipients
          (id, tenant_id, campaign_id, channel_account_id, customer_id, conversation_id)
          VALUES (${uuidv7()}, ${tenant}, ${t.campaign}, ${t.account}, ${t.customer}, ${t.conversation})
          ON CONFLICT (tenant_id, campaign_id, customer_id) WHERE enrollment_id IS NULL
          DO UPDATE SET updated_at = clock_timestamp() RETURNING id`);
        expect(retry.rows).toEqual([{ id: t.recipient }]);
        expect(
          (
            await tx.execute(sql`SELECT enrollment_id, due_at, replied_at, step_no
              FROM campaign_recipients WHERE id = ${t.recipient}`)
          ).rows,
        ).toEqual([{ enrollment_id: null, due_at: null, replied_at: null, step_no: 1 }]);

        await tx.execute(sql`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'no_thread',
          decided_at = now(), conversation_id = NULL WHERE id = ${t.recipient}`);
        const attached = await tx.execute(sql`UPDATE campaign_recipients
          SET conversation_id = ${t.conversation}, status = 'pending', reason_code = NULL, decided_at = NULL
          WHERE id = ${t.recipient} RETURNING conversation_id, status`);
        expect(attached.rows).toEqual([{ conversation_id: t.conversation, status: 'pending' }]);
        const queued = await tx.execute(sql`UPDATE campaign_recipients
          SET status = 'queued', queued_at = now(), updated_at = now()
          WHERE id = ${t.recipient} RETURNING status`);
        expect(queued.rows).toEqual([{ status: 'queued' }]);

        const wrongAccount = ids();
        await seed(tx, tenant, wrongAccount);
        await deny(
          sql`UPDATE campaign_recipients SET conversation_id = ${wrongAccount.conversation}
            WHERE id = ${t.recipient}`,
          '23503',
        );
        await deny(
          sql`UPDATE campaign_recipients SET replied_at = now() WHERE id = ${t.recipient}`,
          '23514',
        );
        const sent = await tx.execute(sql`UPDATE campaign_recipients
          SET status = 'sent', message_id = ${uuidv7()}, message_sent_at = now(), decided_at = now()
          WHERE id = ${t.recipient} RETURNING status`);
        expect(sent.rows).toEqual([{ status: 'sent' }]);
        const replied = await tx.execute(sql`UPDATE campaign_recipients SET replied_at = now()
          WHERE id = ${t.recipient} RETURNING replied_at IS NOT NULL AS replied`);
        expect(replied.rows).toEqual([{ replied: true }]);
        for (const column of [
          'id',
          'customer_id',
          'campaign_id',
          'channel_account_id',
          'tenant_id',
          'enrollment_id',
          'step_no',
          'due_at',
        ]) {
          const key = sql.identifier(column);
          await deny(
            sql`UPDATE campaign_recipients SET ${key} = ${key} WHERE id = ${t.recipient}`,
            '42501',
          );
        }
        await deny(sql`DELETE FROM campaign_recipients WHERE id = ${t.recipient}`, '42501');
        await deny(sql`TRUNCATE campaign_recipients`, '42501');
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('fails without a tenant context on a fresh connection', async () => {
    await onFreshConnection(async (q) => {
      // 42704: unrecognized configuration parameter "app.tenant_id".
      expect(await sqlState(q('SELECT count(*) FROM campaign_recipients'))).toBe('42704');
    });
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert campaign recipients',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          await q("SELECT set_config('app.tenant_id', $1, true)", [uuidv7()]);
          await q('SAVEPOINT recipient_probe');
          expect(await sqlState(q('SELECT * FROM campaign_recipients'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT recipient_probe');
          expect(await sqlState(q('INSERT INTO campaign_recipients DEFAULT VALUES'))).toBe('42501');
          await q('ROLLBACK TO SAVEPOINT recipient_probe');
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

describe('migration 0073: customer import/export runtime privileges', () => {
  const fixture = async (label: string) => ({
    tenant: await createTestTenant(label),
    user: uuidv7(),
    branch: uuidv7(),
    importId: uuidv7(),
    exportId: uuidv7(),
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const seed = async (tx: Tx, t: Fixture) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${t.tenant}, 'Import/export user', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO customer_imports
      (id, tenant_id, created_by, file_key, file_bytes, row_count, branch_ids,
       preview_valid, preview_duplicate, preview_invalid, file_expires_at)
      VALUES (${t.importId}, ${t.tenant}, ${t.user}, ${`tenants/${t.tenant}/imports/test.xlsx`},
        1, 0, ARRAY[${t.branch}]::uuid[], 0, 0, 0, now() + interval '1 hour')`);
    await tx.execute(sql`INSERT INTO customer_exports
      (id, tenant_id, created_by, format, filter, branch_ids, row_count)
      VALUES (${t.exportId}, ${t.tenant}, ${t.user}, 'xlsx', '{}', ARRAY[${t.branch}]::uuid[], 0)`);
  };

  it('isolates both tables, allows state updates only, and rejects foreign-tenant writes', async () => {
    const a = await fixture('Customer import/export A');
    const b = await fixture('Customer import/export B');
    await withTenant(b.tenant, (tx) => seed(tx, b));
    const rollback = new Error('rollback customer import/export probe');
    await expect(
      withTenant(a.tenant, async (tx) => {
        await seed(tx, a);
        for (const table of ['customer_imports', 'customer_exports'] as const) {
          expect((await tx.execute(sql.raw(`SELECT id FROM ${table}`))).rows).toContainEqual({
            id: table === 'customer_imports' ? a.importId : a.exportId,
          });
          expect(
            (
              await tx.execute(
                sql`SELECT id FROM ${sql.raw(table)} WHERE id = ${table === 'customer_imports' ? b.importId : b.exportId}`,
              )
            ).rows,
          ).toEqual([]);
          const foreignId = table === 'customer_imports' ? b.importId : b.exportId;
          expect(
            (
              await tx.execute(
                sql`UPDATE ${sql.raw(table)} SET updated_at = now() WHERE id = ${foreignId} RETURNING id`,
              )
            ).rows,
          ).toEqual([]);
          await tx.execute(sql`SAVEPOINT import_export_probe`);
          const foreignInsert =
            table === 'customer_imports'
              ? sql`INSERT INTO customer_imports
                  (id,tenant_id,created_by,file_key,file_bytes,row_count,branch_ids,preview_valid,preview_duplicate,preview_invalid,file_expires_at)
                  VALUES (${uuidv7()},${b.tenant},${b.user},${`tenants/${b.tenant}/imports/foreign.xlsx`},1,0,ARRAY[${b.branch}]::uuid[],0,0,0,now()+interval '1 hour')`
              : sql`INSERT INTO customer_exports
                  (id,tenant_id,created_by,format,filter,branch_ids,row_count)
                  VALUES (${uuidv7()},${b.tenant},${b.user},'xlsx','{}',ARRAY[${b.branch}]::uuid[],0)`;
          expect(await sqlState(tx.execute(foreignInsert))).toBe('42501');
          await tx.execute(sql`ROLLBACK TO SAVEPOINT import_export_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT import_export_probe`);

          const id = table === 'customer_imports' ? a.importId : a.exportId;
          for (const column of ['created_by', 'branch_ids', 'row_count']) {
            const key = sql.identifier(column);
            await tx.execute(sql`SAVEPOINT import_export_probe`);
            expect(
              await sqlState(
                tx.execute(sql`UPDATE ${sql.raw(table)} SET ${key} = ${key} WHERE id = ${id}`),
              ),
            ).toBe('42501');
            await tx.execute(sql`ROLLBACK TO SAVEPOINT import_export_probe`);
            await tx.execute(sql`RELEASE SAVEPOINT import_export_probe`);
          }
          await tx.execute(sql`SAVEPOINT import_export_probe`);
          expect(
            await sqlState(tx.execute(sql`DELETE FROM ${sql.raw(table)} WHERE id = ${id}`)),
          ).toBe('42501');
          await tx.execute(sql`ROLLBACK TO SAVEPOINT import_export_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT import_export_probe`);
          await tx.execute(sql`SAVEPOINT import_export_probe`);
          expect(await sqlState(tx.execute(sql`TRUNCATE ${sql.raw(table)}`))).toBe('42501');
          await tx.execute(sql`ROLLBACK TO SAVEPOINT import_export_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT import_export_probe`);
        }
        const importUpdate = await tx.execute(sql`UPDATE customer_imports
          SET status = 'running', confirmed_by = ${a.user}, confirmed_at = now(), updated_at = now()
          WHERE id = ${a.importId} RETURNING status`);
        expect(importUpdate.rows).toEqual([{ status: 'running' }]);
        const exportUpdate = await tx.execute(sql`UPDATE customer_exports
          SET status = 'running', updated_at = now() WHERE id = ${a.exportId} RETURNING status`);
        expect(exportUpdate.rows).toEqual([{ status: 'running' }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it.each(['customer_imports', 'customer_exports'] as const)(
    '%s fails without app.tenant_id on a fresh connection',
    async (table) => {
      await onFreshConnection(async (q) => {
        expect(await sqlState(q(`SELECT count(*) FROM ${table}`))).toBe('42704');
      });
    },
  );

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert either customer import/export table',
    async (role) => {
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          await q("SELECT set_config('app.tenant_id', $1, true)", [uuidv7()]);
          for (const table of ['customer_imports', 'customer_exports']) {
            await q('SAVEPOINT import_export_role_probe');
            expect(await sqlState(q(`SELECT * FROM ${table}`))).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT import_export_role_probe');
            expect(await sqlState(q(`INSERT INTO ${table} DEFAULT VALUES`))).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT import_export_role_probe');
          }
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') await onRelayConnection(probe, platformConfig());
      else if (role === 'spa_gateway') await onGatewayConnection(probe);
      else await onRelayConnection(probe);
    },
  );
});

describe('migration 0063: time-off and shift-swap runtime privileges', () => {
  const fixture = async () => ({
    tenant: await createTestTenant('Time off and swaps'),
    branch: uuidv7(),
    user: uuidv7(),
    template: uuidv7(),
    timeOff: uuidv7(),
    shiftSwap: uuidv7(),
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
  const insertTimeOff = (t: Fixture, id = t.timeOff) => sql`INSERT INTO time_off_requests
    (id, tenant_id, branch_id, user_id, starts_at, ends_at, requested_by)
    VALUES (${id}, ${t.tenant}, ${t.branch}, ${t.user}, '2026-11-22 01:00Z', '2026-11-22 02:00Z', ${t.user})`;
  const insertShiftSwap = (t: Fixture, id = t.shiftSwap) => sql`INSERT INTO shift_swap_requests
    (id, tenant_id, branch_id, user_id, source_work_date, target_work_date, target_template_id)
    VALUES (${id}, ${t.tenant}, ${t.branch}, ${t.user}, '2026-11-22', '2026-11-23', ${t.template})`;
  const seed = async (tx: Tx, t: Fixture) => {
    await tx.insert(schema.branches).values({ id: t.branch, tenantId: t.tenant, name: 'Branch' });
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${t.user}, ${t.tenant}, 'Performer', ${`${t.user}@spa.vn`})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${t.tenant}, ${t.branch}, ${t.user})`);
    await tx.insert(schema.shiftTemplates).values({
      id: t.template,
      tenantId: t.tenant,
      branchId: t.branch,
      name: 'Morning',
    });
    await tx.execute(insertTimeOff(t));
    await tx.execute(insertShiftSwap(t));
  };

  it('isolates both request tables, limits updates and inserts append-only histories', async () => {
    const a = await fixture();
    const b = await fixture();
    await withTenant(b.tenant, (tx) => seed(tx, b));
    const rollback = new Error('rollback time-off and shift-swap test');
    try {
      await expect(
        withTenant(a.tenant, async (tx) => {
          await seed(tx, a);
          expect((await tx.execute(sql`SELECT id FROM time_off_requests`)).rows).toEqual([
            { id: a.timeOff },
          ]);
          expect((await tx.execute(sql`SELECT id FROM shift_swap_requests`)).rows).toEqual([
            { id: a.shiftSwap },
          ]);

          for (const statement of [
            insertTimeOff(b, uuidv7()),
            insertShiftSwap(b, uuidv7()),
            sql`UPDATE time_off_requests SET user_id = user_id WHERE id = ${a.timeOff}`,
            sql`UPDATE time_off_requests SET branch_id = branch_id WHERE id = ${a.timeOff}`,
            sql`UPDATE time_off_requests SET starts_at = starts_at WHERE id = ${a.timeOff}`,
            sql`UPDATE time_off_requests SET requested_by = requested_by WHERE id = ${a.timeOff}`,
            sql`UPDATE shift_swap_requests SET user_id = user_id WHERE id = ${a.shiftSwap}`,
            sql`UPDATE shift_swap_requests SET branch_id = branch_id WHERE id = ${a.shiftSwap}`,
            sql`UPDATE shift_swap_requests SET source_work_date = source_work_date WHERE id = ${a.shiftSwap}`,
            sql`DELETE FROM time_off_requests WHERE id = ${a.timeOff}`,
            sql`DELETE FROM shift_swap_requests WHERE id = ${a.shiftSwap}`,
            sql`UPDATE time_off_request_history SET to_status = 'approved' WHERE tenant_id = ${a.tenant}`,
            sql`DELETE FROM time_off_request_history WHERE tenant_id = ${a.tenant}`,
            sql`TRUNCATE time_off_request_history`,
            sql`UPDATE shift_swap_request_history SET to_status = 'approved' WHERE tenant_id = ${a.tenant}`,
            sql`DELETE FROM shift_swap_request_history WHERE tenant_id = ${a.tenant}`,
            sql`TRUNCATE shift_swap_request_history`,
            sql`DELETE FROM shift_swap_requests WHERE id = ${a.shiftSwap}`,
          ] as const) {
            await tx.execute(sql`SAVEPOINT request_privilege_probe`);
            expect(await sqlState(tx.execute(statement))).toBe('42501');
            await tx.execute(sql`ROLLBACK TO SAVEPOINT request_privilege_probe`);
            await tx.execute(sql`RELEASE SAVEPOINT request_privilege_probe`);
          }

          const updatedTimeOff = await tx.execute(sql`UPDATE time_off_requests
            SET status = 'approved', decided_by = ${a.user}, decided_at = clock_timestamp(),
              version = version + 1, updated_at = now()
            WHERE id = ${a.timeOff} RETURNING version`);
          expect(updatedTimeOff.rows).toEqual([{ version: 2 }]);
          const updatedShiftSwap = await tx.execute(sql`UPDATE shift_swap_requests
            SET status = 'rejected', decided_by = ${a.user}, decided_at = clock_timestamp(),
              decision_reason = 'No coverage', version = version + 1, updated_at = now()
            WHERE id = ${a.shiftSwap} RETURNING version`);
          expect(updatedShiftSwap.rows).toEqual([{ version: 2 }]);

          const timeOffHistory = await tx.execute(sql`INSERT INTO time_off_request_history
            (id, tenant_id, request_id, from_status, to_status, actor_user_id)
            VALUES (${uuidv7()}, ${a.tenant}, ${a.timeOff}, NULL, 'pending', ${a.user})
            RETURNING created_at`);
          expect(timeOffHistory.rows[0]?.created_at).toEqual(expect.any(String));
          const shiftSwapHistory = await tx.execute(sql`INSERT INTO shift_swap_request_history
            (id, tenant_id, request_id, from_status, to_status, actor_user_id)
            VALUES (${uuidv7()}, ${a.tenant}, ${a.shiftSwap}, NULL, 'pending', ${a.user})
            RETURNING created_at`);
          expect(shiftSwapHistory.rows[0]?.created_at).toEqual(expect.any(String));

          await tx.execute(sql`SAVEPOINT history_timestamp_probe`);
          expect(
            await sqlState(
              tx.execute(sql`INSERT INTO time_off_request_history
              (id, tenant_id, request_id, from_status, to_status, created_at)
              VALUES (${uuidv7()}, ${a.tenant}, ${a.timeOff}, NULL, 'pending', now())`),
            ),
          ).toBe('42501');
          await tx.execute(sql`ROLLBACK TO SAVEPOINT history_timestamp_probe`);
          await tx.execute(sql`RELEASE SAVEPOINT history_timestamp_probe`);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await asOwnerTenant(b.tenant, async (client) => {
        await client.query('DELETE FROM shift_swap_requests WHERE id = $1', [b.shiftSwap]);
        await client.query('DELETE FROM time_off_requests WHERE id = $1', [b.timeOff]);
        await client.query('DELETE FROM shift_templates WHERE id = $1', [b.template]);
        await client.query('DELETE FROM branch_performers WHERE user_id = $1', [b.user]);
        await client.query('DELETE FROM users WHERE id = $1', [b.user]);
        await client.query('DELETE FROM branches WHERE id = $1', [b.branch]);
      });
    }
  });

  it.each(['spa_platform', 'spa_gateway', 'spa_relay'])(
    '%s cannot select or insert any time-off or shift-swap table',
    async (role) => {
      const tables = [
        'time_off_requests',
        'shift_swap_requests',
        'time_off_request_history',
        'shift_swap_request_history',
      ];
      const probe = async (q: Query) => {
        expect(await q('SELECT current_user AS who')).toEqual([{ who: role }]);
        await q('BEGIN');
        try {
          const tenant = uuidv7();
          await q("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
          for (const table of tables) {
            await q('SAVEPOINT request_role_probe');
            expect(await sqlState(q(`SELECT * FROM ${table}`))).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT request_role_probe');
            await q('RELEASE SAVEPOINT request_role_probe');
            await q('SAVEPOINT request_role_probe');
            expect(
              await sqlState(
                q(`INSERT INTO ${table} (id, tenant_id) VALUES ($1, $2)`, [uuidv7(), tenant]),
              ),
            ).toBe('42501');
            await q('ROLLBACK TO SAVEPOINT request_role_probe');
            await q('RELEASE SAVEPOINT request_role_probe');
          }
        } finally {
          await q('ROLLBACK');
        }
      };
      if (role === 'spa_platform') {
        await onRelayConnection(probe, platformConfig());
      } else if (role === 'spa_gateway') {
        await onGatewayConnection(probe);
      } else {
        await onRelayConnection(probe);
      }
    },
  );
});

/** Read when a probe connects (never at collection); fails by variable name, never value. */
function platformConfig(): RelayDatabaseConfig {
  const { DB_PLATFORM_USER: user, DB_PLATFORM_PASSWORD: secret } = process.env;
  if (user !== 'spa_platform' || !secret) {
    throw new Error('DB_PLATFORM_USER=spa_platform and DB_PLATFORM_PASSWORD must be set (tools)');
  }
  const { host, port, database } = loadAppDatabaseConfig();
  return Object.freeze({ host, port, database, user, password: () => secret });
}

// Migration 0008 (S1-03b, CLAUDE.md invariant 1 exception 3) and 010-roles.sh, as seen by spa_platform
// itself. The connection is a short-lived test probe on the tools service's DB_PLATFORM_* (the
// validated parser and withPlatform / withPlatformTenant arrive in S1-03c); "withPlatformTenant(A)"
// is emulated as a transaction-local app.tenant_id. Every write is rolled back: spa_platform has no
// DELETE on tenants, so nothing it creates here may persist.
describe('migration 0008: spa_platform bootstrap grants', () => {
  const platform = <T>(steps: (q: Query) => Promise<T>) =>
    onRelayConnection(steps, platformConfig());
  /** Runs `steps` in a transaction scoped to `tenant` (set_config local), then rolls back. A failed
   * ROLLBACK never replaces the error of `steps`, the SQLSTATE under test. */
  const asTenant = (tenant: string, steps: (q: Query) => Promise<unknown>) =>
    platform(async (q) => {
      await q('BEGIN');
      let result: unknown;
      try {
        await q(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
        result = await steps(q);
      } catch (error) {
        await q('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await q('ROLLBACK');
      return result;
    });
  const insertTenant = (q: Query, id: string, tenantId = id) =>
    q(`INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $2, 'Spa platform', $3)`, [
      id,
      tenantId,
      freshSlug(),
    ]);

  it('connects as spa_platform: no elevated attribute, membership or owned object', async () => {
    const [row] = await platform((q) =>
      q(`SELECT current_user AS who, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole,
                r.rolreplication,
                (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
                (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS owned
           FROM pg_roles r WHERE r.rolname = current_user`),
    );
    expect(row).toEqual({
      who: 'spa_platform',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      memberships: 0,
      owned: 0,
    });
  });

  it('holds no table-level privilege on tenants (column UPDATE, directory SELECT only) and SELECT only on tenant_domains (INSERT, DELETE revoked in 0030)', async () => {
    const tables = [...TABLES, 'tenant_domains'];
    const rows = await platform((q) =>
      q(
        `SELECT t AS "table", string_agg(p, ',' ORDER BY p) AS held
           FROM unnest($1::text[]) AS t,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
          WHERE has_table_privilege(to_regclass('public.' || t), p)
          GROUP BY t ORDER BY t`,
        [tables],
      ),
    );
    expect(rows).toEqual([{ table: 'tenant_domains', held: 'SELECT' }]); // INSERT, DELETE: revoked in 0030
    // Every listed table exists (has_table_privilege(NULL, ...) would hide a missing one), and the
    // only column grants of spa_platform are UPDATE of tenants.name, status, updated_at (0011,
    // S1-04b), of the subscription plan, quotas, dates and updated_at (0013, S1-04d), and SELECT of
    // tenants.id, the maintenance directory (0019, S1-06c; the matrix sees table level only).
    // Its own global platform_* tables (0020, S1-15a) are asserted in platform-storage.test.*.
    const [check] = await platform((q) =>
      q(
        `SELECT bool_and(to_regclass('public.' || t) IS NOT NULL) AS all_exist,
                (SELECT string_agg(c.relname || '.' || t.attname || ':' || a.privilege_type, ','
                                   ORDER BY c.relname COLLATE "C", t.attname COLLATE "C", a.privilege_type)
                   FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a
                  WHERE a.grantee = 'spa_platform'::regrole
                    AND c.relname NOT LIKE 'platform\\_%') AS column_grants
           FROM unnest($1::text[]) AS t`,
        [tables],
      ),
    );
    expect(check).toEqual({
      all_exist: true,
      column_grants: [
        // subscriptions (0023 SELECT of every column; its 0013 UPDATE was revoked in 0029) and tenants
        // (0019/0023 SELECT of the directory columns; its 0011 UPDATE was revoked in 0029), sorted as the query orders them.
        ...[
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
          ].map((c) => [c, 'SELECT']),
        ]
          .sort((x, y) => (x.join() < y.join() ? -1 : 1))
          .map(([c, p]) => `subscriptions.${c}:${p}`),
        ...[
          ...['created_at', 'id', 'name', 'slug', 'status', 'updated_at'].map((c) => [c, 'SELECT']),
        ]
          .sort((x, y) => (x.join() < y.join() ? -1 : 1))
          .map(([c, p]) => `tenants.${c}:${p}`),
      ].join(','),
    });
    const [fn] = await platform((q) =>
      q(`SELECT has_function_privilege('public.lookup_tenant(text)', 'EXECUTE') AS lookup`),
    );
    expect(fn).toEqual({ lookup: false });
  });

  it('is denied (ACL, 42501) any read or other write of tenant tables, even inside a tenant', async () => {
    const tenant = uuidv7();
    // tenants: only the directory columns are readable (0019, 0023), so read another column.
    const read = (table: string) =>
      table === 'tenants'
        ? 'SELECT settings FROM tenants LIMIT 1'
        : `SELECT 1 FROM ${table} LIMIT 1`;
    for (const table of TABLES) {
      // Tenant-free (withPlatform) it fails too, but the planner may evaluate a PUBLIC tenant
      // policy's current_setting before the ACL check (42704, see 0006): either way, no rows.
      // tenants has no PUBLIC policy since 0019, so there it is the ACL alone.
      const free = await sqlState(platform((q) => q(read(table))));
      if (table === 'tenants') expect(free).toBe('42501');
      else expect(['42501', '42704']).toContain(free);
      // With a tenant context the policy evaluates fine, so this is the ACL itself.
      expect(await sqlState(asTenant(tenant, (q) => q(read(table))))).toBe('42501');
    }
    for (const statement of [
      // UPDATE of name / status / updated_at is granted (S1-04b, 0011); no other column.
      `UPDATE tenants SET slug = 'xyz'`,
      `UPDATE tenants SET settings = '{}'`,
      `DELETE FROM tenants`,
      `INSERT INTO branches (id, tenant_id, name) VALUES ('${uuidv7()}', '${tenant}', 'x')`,
      // No SELECT beyond the directory columns: RETURNING another column is denied too.
      `INSERT INTO tenants (id, tenant_id, name) VALUES ('${tenant}', '${tenant}', 'x') RETURNING settings`,
      `UPDATE tenant_domains SET hostname = 'x.example'`,
      `TRUNCATE tenant_domains`,
    ]) {
      expect(await sqlState(asTenant(tenant, (q) => q(statement))), statement).toBe('42501');
    }
  });

  it('INSERT on tenants (0027) and INSERT/DELETE on tenant_domains (0030) are refused to spa_platform in every context', async () => {
    const a = uuidv7();
    const b = uuidv7();
    // The ACL answers before RLS: no context, own context, another tenant's id, row_security off.
    expect(await sqlState(platform((q) => insertTenant(q, a)))).toBe('42501');
    expect(await sqlState(asTenant(a, (q) => insertTenant(q, a)))).toBe('42501');
    expect(await sqlState(asTenant(a, (q) => insertTenant(q, b)))).toBe('42501');
    expect(await sqlState(asTenant(a, (q) => insertTenant(q, a, b)))).toBe('42501');
    expect(
      await sqlState(
        asTenant(a, async (q) => {
          await q('SET LOCAL row_security = off');
          await insertTenant(q, a);
        }),
      ),
    ).toBe('42501');
    // A tenant created the valid way (the fixture writes as the owner) is visible to its routing row.
    await createTestTenant('Spa routed', a);
    // The routing row cannot be written or deleted directly any more (0030): the privilege check
    // answers first, with or without a tenant context.
    const host = `s1-03b-${a}.spa.localhost`;
    const insert = `INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES ('${uuidv7()}', '${a}', '${host}')`;
    expect(await sqlState(platform((q) => q(insert)))).toBe('42501');
    expect(await sqlState(asTenant(a, (q) => q(insert)))).toBe('42501');
    expect(
      await sqlState(asTenant(a, (q) => q(`DELETE FROM tenant_domains WHERE tenant_id = '${a}'`))),
    ).toBe('42501');
    // Reads stay: a routing row that really exists (written by the owner, as the definers do) is
    // visible to spa_platform, exactly one row.
    const real = `s1-16p-${a}.spa.localhost`;
    await asOwnerTenant(a, (c) =>
      c.query(
        `INSERT INTO tenant_domains (id, tenant_id, hostname, is_default) VALUES ($1, $2, $3, true)`,
        [uuidv7(), a, real],
      ),
    );
    expect(
      await asTenant(a, (q) =>
        q(`SELECT tenant_id FROM tenant_domains WHERE hostname = '${real}'`),
      ),
    ).toEqual([{ tenant_id: a }]);
  });
});

// drizzle's migrator applies only migrations whose journal `when` is newer than the last applied one,
// so a branch whose migration was generated before one merged from dev would be silently skipped.
interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

function journalProblems(entries: JournalEntry[], sqlFiles: string[]): string[] {
  const problems = entries.flatMap((entry, i) => {
    const prev = entries[i - 1];
    if (entry.idx !== i) return [`${entry.tag}: idx ${entry.idx}, expected ${i}`];
    if (prev && entry.when <= prev.when) return [`${entry.tag}: when is not after ${prev.tag}`];
    return [];
  });
  const tags = new Set(entries.map((e) => e.tag));
  const files = new Set(sqlFiles.map((f) => f.replace(/\.sql$/, '')));
  problems.push(...[...files].filter((f) => !tags.has(f)).map((f) => `${f}.sql: no journal entry`));
  problems.push(...[...tags].filter((t) => !files.has(t)).map((t) => `${t}: no .sql file`));
  return problems;
}

describe('migration journal', () => {
  const a = { idx: 0, when: 100, tag: '0000_a' };
  const b = { idx: 1, when: 200, tag: '0001_b' };
  it.each([
    { name: 'ordered', entries: [a, b], files: ['0000_a.sql', '0001_b.sql'], problems: [] },
    {
      name: 'older when after a merge',
      entries: [a, { ...b, when: 50 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: when is not after 0000_a'],
    },
    {
      name: 'equal when',
      entries: [a, { ...b, when: 100 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: when is not after 0000_a'],
    },
    {
      name: 'idx gap',
      entries: [a, { ...b, idx: 2 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: idx 2, expected 1'],
    },
    {
      name: 'missing pieces',
      entries: [a],
      files: ['0001_b.sql'],
      problems: ['0001_b.sql: no journal entry', '0000_a: no .sql file'],
    },
  ])('journalProblems: $name', ({ entries, files, problems }) => {
    expect(journalProblems(entries, files)).toEqual(problems);
  });

  it('apps/api/db/migrations: journal strictly increasing, one entry per .sql file', () => {
    const dir = new URL('../../db/migrations/', import.meta.url);
    const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', dir), 'utf8')) as {
      entries: JournalEntry[];
    };
    const sqlFiles = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(journal.entries.length).toBeGreaterThan(0);
    expect(journalProblems(journal.entries, sqlFiles)).toEqual([]);
  });
});

// A FOREIGN KEY added to an existing table (ADD CONSTRAINT ... FOREIGN KEY, ADD FOREIGN KEY, or
// ADD COLUMN ... REFERENCES) makes PostgreSQL validate it with a query on the referenced table. If
// that table has FORCE RLS (tenants, branches, every tenant table) the policy fails without tenant
// context (42704): declare the FK inside CREATE TABLE instead (see the header of
// src/db/schema/index.ts). The FORCE RLS set comes from the catalog after migrating. 0000 is
// grandfathered: it adds branches_tenant_fk while both tables are new and empty, before FORCE RLS,
// and is already applied. ATTACH PARTITION and VALIDATE CONSTRAINT validate FKs as well (see
// fkValidationsTo). 0005 is reviewed: audit_logs_ensure_partitions() attaches each new, empty month
// after revoking the owner's SELECT on it, so the cloned FKs are checked row by row (zero rows)
// instead of by a join query on the FORCE RLS tables (header of 0005; audit-partitions.test.sql
// step 0 catches a Postgres release that changes this).
const ALTER_FK_TO_FORCE_RLS_ALLOWED: Readonly<Record<string, string[]>> = {
  '0000_tenants_branches.sql': ['branches_tenant_fk'],
  // S3-03a: new nullable self-FK; SELECT revoked/restored around validation, as in 0005.
  '0044_s3_customer_profile_merge.sql': ['customers_merged_into_fk'],
  // S4-03b: FK of the existing nullable appointments.booking_link_id (null on every row) to the new
  // booking_links; SELECT revoked/restored around validation, as in 0044.
  '0056_s4_booking_links_holds.sql': ['appointments_booking_link_fk'],
  // S4-03c: FK of the existing nullable customer_clinical_notes.appointment_id (null on every row
  // the API wrote) to appointments; SELECT revoked/restored around validation, as in 0056.
  '0057_s4_appointment_refs.sql': ['customer_clinical_notes_appointment_fk'],
  // S5-03b: FK of the new nullable acknowledgement user to users; SELECT revoked/restored around validation.
  '0064_s5_appointment_reminders.sql': ['appointments_performer_ack_by_fk'],
  // S6-04b: FK of the new nullable booking_links.campaign_id (null on every row) to campaigns;
  // SELECT revoked/restored around validation, as in 0056.
  '0070_s6_booking_links_campaign.sql': ['booking_links_campaign_fk'],
  // S7-03b: nullable enrollment FK on existing recipients; owner SELECT must be revoked/restored
  // around validation, as in 0070. The exact entry also detects a missing FK or migration.
  '0076_s7_campaign_recipient_steps.sql': ['campaign_recipients_enrollment_fk'],
  // S8-05: the new nullable ledger link is NULL on all pre-migration movements; MATCH SIMPLE skips
  // those rows while validating the FK to the newly created table, with owner SELECT revoked/restored.
  '0084_s8_purchase_orders.sql': ['stock_movements_purchase_order_line_fk'],
  // S16-06a: FKs of the existing person column of shifts/time_off_requests/shift_swap_requests to
  // users (every row already satisfied the old FK to branch_performers, which references users);
  // owner SELECT revoked/restored around validation, as in 0056.
  '0090_s16_staff_schedule_keys.sql': [
    'shifts_user_fk',
    'time_off_requests_user_fk',
    'shift_swap_requests_user_fk',
    'validate constraint public.shifts.shifts_user_fk',
    'validate constraint public.time_off_requests.time_off_requests_user_fk',
    'validate constraint public.shift_swap_requests.shift_swap_requests_user_fk',
  ],
  // S15-05a: booking_links_conversation_fk re-created on (tenant_id, conversation_id); owner SELECT
  // revoked/restored around validation, as in 0070.
  '0094_s15_booking_link_conversation_fk.sql': ['booking_links_conversation_fk'],
  // S12-01a: FK of the new nullable appointment_holds.customer_id (NULL on every row) to customers;
  // SELECT revoked/restored around validation, as in 0056.
  '0107_s12_portal_booking.sql': ['appointment_holds_customer_fk'],
  // S13-01a: the 0106 debt, FK of customer_order_items.customer_package_id (NULL on every row the API
  // wrote) to the new customer_packages; SELECT revoked/restored around validation, as in 0056.
  '0108_s13_customer_packages.sql': ['customer_order_items_package_fk'],
  // S32-01: FKs of the new nullable customer_payments.grant_id and order_item_id (NULL on every row)
  // to customer_payments and customer_order_items; SELECT revoked/restored around validation.
  '0130_s32_customer_ledger_grants.sql': [
    'customer_payments_grant_fk',
    'customer_payments_order_item_fk',
  ],
  // S32-04: FK of the new nullable customer_order_items.voucher_id (NULL on every row) to the new
  // vouchers; SELECT revoked/restored around validation, as in 0115.
  '0131_s32_vouchers.sql': ['customer_order_items_voucher_fk'],
  // S25-02a: FK of the new nullable customer_order_items.product_id (NULL on every row) to products;
  // SELECT revoked/restored around validation, as in 0108.
  '0115_s25_order_item_product.sql': ['customer_order_items_product_fk'],
  // S25-03a: FK of the new nullable stock_documents.customer_order_id (NULL on every row) to
  // customer_orders; SELECT revoked/restored around validation, as in 0115.
  '0116_s25_sale_issue_order_link.sql': ['stock_documents_customer_order_fk'],
  // S13-08a: the 0108 gap, FK of customer_packages.catalog_package_id (NULL on every row) to the new
  // service_packages; SELECT revoked/restored around validation, as in 0108.
  '0111_s13_service_package_catalog.sql': ['customer_packages_catalog_package_fk'],
  // S13-03a: the FK of the new nullable customer_clinical_photos.appointment_id (NULL on every row) to
  // appointments; SELECT revoked/restored around validation, as in 0057.
  '0109_s13_clinical_metrics_visibility.sql': ['customer_clinical_photos_appointment_fk'],
  // S15-08a: campaigns_channel_account_fk re-created on (tenant_id, channel_account_id), and
  // campaign_recipients_campaign_fk on (tenant_id, campaign_id) plus the new
  // campaign_recipients_campaign_account_fk to campaign_channel_accounts (backfilled in the same
  // migration); owner SELECT revoked/restored around validation, as in 0094.
  '0097_s15_campaign_channel_accounts.sql': [
    'campaigns_channel_account_fk',
    'campaign_recipients_campaign_fk',
    'campaign_recipients_campaign_account_fk',
  ],
  // S30-01a: FK of the new nullable appointments.customer_package_item_id (NULL on every row) to
  // customer_package_items; SELECT revoked/restored around validation, as in 0108.
  '0139_s30_walk_in_source.sql': ['appointments_package_item_fk'],
  // S33-01a: FK of the new nullable customer_package_usages.grant_id (NULL on every row) to
  // customer_payments; SELECT revoked/restored around validation, as in 0108.
  '0142_s33_package_conversion.sql': ['customer_package_usages_grant_fk'],
  // Segment upload: FKs of the new nullable customer_imports.lookup_account_id and segment_id (NULL on
  // every row); SELECT revoked/restored around validation, as in 0142.
  '0145_segment_upload.sql': ['customer_imports_lookup_account_fk', 'customer_imports_segment_fk'],
  '0005_audit_partition_attach.sql': ['attach partition public.audit_logs'],
  // Same as 0005: new empty table, owner SELECT revoked during ATTACH.
  // Derived from sqlStatements/clauses: dynamic parent %s cannot be resolved.
  '0034_s2_tenant_partitions_raw_events.sql': ['attach partition <unresolved>'],
  // 0035 re-creates the same reviewed tenant_partitions_ensure (adds the messages partitions).
  '0035_s2_messages.sql': ['attach partition <unresolved>'],
  // 0024 re-creates the same reviewed function (adds only the platform-actor trigger check).
  '0024_platform_tenant_audit.sql': ['attach partition public.audit_logs'],
};

/**
 * The statements of `text` split on `;` outside comments, quotes and dollar quotes, followed (in
 * place of each dollar-quoted body, e.g. a DO block) by the statements inside that body.
 */
function sqlStatements(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let i = 0;
  const dollarTag = /\$(?:[A-Za-z_]\w*)?\$/y;
  while (i < text.length) {
    dollarTag.lastIndex = i;
    const tag = dollarTag.exec(text)?.[0];
    if (text.startsWith('--', i) || text.startsWith('/*', i)) {
      const close = text.startsWith('--', i) ? '\n' : '*/';
      const end = text.indexOf(close, i + 2);
      i = end < 0 ? text.length : end + close.length;
      current += ' ';
    } else if (text[i] === "'" || text[i] === '"') {
      let j = i + 1; // a doubled quote is an escaped quote
      while (j < text.length && !(text[j] === text[i] && text[j + 1] !== text[i])) {
        j += text[j] === text[i] ? 2 : 1;
      }
      current += text.slice(i, j + 1);
      i = j + 1;
    } else if (tag) {
      const end = text.indexOf(tag, i + tag.length);
      out.push(...sqlStatements(text.slice(i + tag.length, end < 0 ? text.length : end)));
      current += ' $$ ';
      i = end < 0 ? text.length : end + tag.length;
    } else if (text[i] === ';') {
      out.push(current);
      current = '';
      i += 1;
    } else {
      current += text[i];
      i += 1;
    }
  }
  out.push(current);
  return out.filter((statement) => statement.trim() !== '');
}

/**
 * One entry per ALTER TABLE statement (top level or inside a dollar-quoted body) that references a
 * table in `forceRls` (keys from qualifiedKey, as in FkCatalog), or a dynamic REFERENCES target:
 * the constraint name, else `column <name>` for ADD COLUMN ... REFERENCES, else `<unnamed>`.
 */
function alterTableFksTo(migrationSql: string, forceRls: ReadonlySet<string>): string[] {
  return sqlStatements(migrationSql).flatMap((fragment) => {
    const at = /\bALTER\s+TABLE\b/i.exec(fragment);
    if (!at) return [];
    const statement = fragment.slice(at.index);
    const hit = referencedTables(statement).some((ref) => ref === UNRESOLVED || forceRls.has(ref));
    if (!hit) return [];
    const constraint = /\bADD\s+CONSTRAINT\s+"?([\w$]+)"?/i.exec(statement)?.[1];
    const column =
      /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?(?!CONSTRAINT\b|FOREIGN\b)([\w$]+)"?\s+\w/i.exec(
        statement,
      )?.[1];
    return [constraint ?? (column ? `column ${column}` : '<unnamed>')];
  });
}

// ATTACH PARTITION and VALIDATE CONSTRAINT validate foreign keys with no REFERENCES in the
// statement: ATTACH validates every FK of the partitioned parent (cloned onto the new partition),
// VALIDATE CONSTRAINT checks a NOT VALID FK. Both fail without tenant context (42704) when the
// referenced table has FORCE RLS. Targets resolve against the catalog (migrated state) and the
// declarations of the same file; an operation whose table or constraint resolves to neither
// (dynamic SQL, unknown name, keyword outside an ALTER TABLE) is reported, not ignored.
// ALTER COLUMN ... TYPE on a column of a FK (either side) can rebuild and revalidate that FK, so it
// is reported when the FK involves a FORCE RLS table.

/** Relations and constraints fkValidationsTo resolves against; keys from qualifiedKey. */
interface FkCatalog {
  tables: ReadonlySet<string>;
  forceRls: ReadonlySet<string>;
  /** table -> constraint name -> referenced table (FOREIGN KEY) or null (other constraint). */
  constraints: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** table -> column -> the other table of each FK the column belongs to (either side). */
  fkColumns: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
}

const UNRESOLVED = '<unresolved>';
const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
// Not followed by more of a name, so dynamic SQL does not resolve to a prefix: `public.%I`, a
// literal ending the name before `|| suffix`, or a non-ASCII letter (IDENT is ASCII only).
const NAME_END = String.raw`(?!\s*\.)(?!\s*'?\s*\|\|)(?![\w$"%]|[^\x00-\x7F])`;
const QNAME = String.raw`(${IDENT})(?:\s*\.\s*(${IDENT}))?${NAME_END}`;
const ALTER_TABLE_HEAD = new RegExp(
  String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:${QNAME})?`,
  'i',
);
const CREATE_TABLE_HEAD = new RegExp(
  String.raw`^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:${QNAME})?`,
  'i',
);
/** Where a DDL clause starts inside one statement (dynamic SQL can hold several). */
const CLAUSE_HEAD =
  /\b(?:ALTER|CREATE)\s+(?:(?:OR\s+REPLACE|GLOBAL|LOCAL|TEMP|TEMPORARY|UNLOGGED|FOREIGN|MATERIALIZED|UNIQUE)\s+)*(?:TABLE|INDEX|DOMAIN|VIEW|FUNCTION|PROCEDURE|TRIGGER|SEQUENCE)\b/gi;
const REFERENCES_QNAME = new RegExp(String.raw`\bREFERENCES\s+(?:${QNAME})?`, 'i');
// A constraint being declared (not VALIDATE / DROP / ALTER / RENAME CONSTRAINT): name, next word.
const CONSTRAINT_DECL = new RegExp(
  String.raw`(?<!\b(?:VALIDATE|DROP|ALTER|RENAME)\s+)\bCONSTRAINT\s+(${IDENT})\s+([A-Za-z]+)`,
  'gi',
);
// ALTER [COLUMN] <name> [SET DATA] right before a TYPE keyword of an ALTER TABLE clause.
const ALTER_COLUMN_BEFORE_TYPE = new RegExp(
  String.raw`\bALTER\s+(?:COLUMN\s+)?(${IDENT})${NAME_END}\s+(?:SET\s+DATA\s+)?$`,
  'i',
);
const VALIDATION_OP = new RegExp(
  String.raw`\b(ATTACH\s+PARTITION|VALIDATE\s+CONSTRAINT)\b(?:\s+(${IDENT})${NAME_END})?`,
  'gi',
);

function identName(raw: string): string {
  // PostgreSQL folds unquoted names in ASCII only.
  return raw.startsWith('"')
    ? raw.slice(1, -1).replace(/""/g, '"')
    : raw.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function qualifiedKey(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/** A QNAME match as a key (unqualified means `public`), else null. */
function qnameKey(first: string | undefined, second: string | undefined): string | null {
  if (first === undefined) return null;
  return second === undefined
    ? qualifiedKey('public', identName(first))
    : qualifiedKey(identName(first), identName(second));
}

/** All REFERENCES targets in `text`, `<unresolved>` for a dynamic one. */
function referencedTables(text: string): string[] {
  const all = new RegExp(REFERENCES_QNAME.source, 'gi');
  return [...text.matchAll(all)].map((m) => qnameKey(m[1], m[2]) ?? UNRESOLVED);
}

type ClauseKind = 'alter-table' | 'create-table' | 'alter-index' | 'alter-domain' | 'other';

function clauses(statement: string): { kind: ClauseKind; table: string | null; text: string }[] {
  const heads = [...statement.matchAll(CLAUSE_HEAD)].map((m) => m.index);
  const leading = statement.slice(0, heads[0] ?? statement.length).trim() !== '';
  const starts = leading ? [0, ...heads] : heads;
  return starts.map((start, i) => {
    const text = statement.slice(start, starts[i + 1] ?? statement.length);
    const alter = ALTER_TABLE_HEAD.exec(text);
    if (alter) return { kind: 'alter-table', table: qnameKey(alter[1], alter[2]), text };
    const create = CREATE_TABLE_HEAD.exec(text);
    if (create) return { kind: 'create-table', table: qnameKey(create[1], create[2]), text };
    if (/^ALTER\s+INDEX\b/i.test(text)) return { kind: 'alter-index', table: null, text };
    if (/^ALTER\s+DOMAIN\b/i.test(text)) return { kind: 'alter-domain', table: null, text };
    return { kind: 'other', table: null, text };
  });
}

/**
 * One entry per ATTACH PARTITION / VALIDATE CONSTRAINT (top level or in a dollar-quoted body) that
 * validates a FK to a table in `catalog.forceRls`: `attach partition <parent>` or `validate
 * constraint <table>.<name>`; `<unresolved>` in place of a target that cannot be resolved.
 */
function fkValidationsTo(migrationSql: string, catalog: FkCatalog): string[] {
  const all = sqlStatements(migrationSql).flatMap(clauses);
  // Declarations in this file: tables created, FK targets and named constraints per table.
  const created = new Set<string>();
  const tableRefs = new Map<string, string[]>();
  const declared = new Map<string, Map<string, string | null>>();
  for (const { kind, table, text } of all) {
    if ((kind !== 'alter-table' && kind !== 'create-table') || table === null) continue;
    if (kind === 'create-table') created.add(table);
    tableRefs.set(table, [...(tableRefs.get(table) ?? []), ...referencedTables(text)]);
    const names = declared.get(table) ?? new Map<string, string | null>();
    declared.set(table, names);
    for (const m of text.matchAll(CONSTRAINT_DECL)) {
      const isFk = /^(?:FOREIGN|REFERENCES)$/i.test(m[2]!);
      names.set(
        identName(m[1]!),
        isFk ? (referencedTables(text.slice(m.index))[0] ?? UNRESOLVED) : null,
      );
    }
  }
  const hazard = (ref: string | null | undefined) =>
    ref != null && (ref === UNRESOLVED || catalog.forceRls.has(ref));

  const columnTypes = all.flatMap(({ kind, table, text }) =>
    kind !== 'alter-table'
      ? []
      : [...text.matchAll(/\bTYPE\b/gi)].flatMap((m) => {
          const before = text.slice(0, m.index);
          const after = text.slice(m.index + m[0].length);
          // Only JSON's exact 'type' key and .type() method are harmless TYPE tokens.
          // Keep bare literals visible: dynamic SQL may assemble a real TYPE action from them.
          if (
            (m[0] === 'type' && /->>?\s*'$/.test(before) && /^'(?!')/.test(after)) ||
            (before.endsWith('.') && after.startsWith('('))
          ) {
            return [];
          }
          const label = 'alter column type';
          const column = ALTER_COLUMN_BEFORE_TYPE.exec(before)?.[1];
          if (table === null || column === undefined) return [`${label} ${UNRESOLVED}`];
          if (!catalog.tables.has(table) && !created.has(table)) return [`${label} ${UNRESOLVED}`];
          const name = identName(column);
          const partners = catalog.fkColumns.get(table)?.get(name) ?? [];
          const fkHazard =
            partners.length > 0 &&
            (catalog.forceRls.has(table) || partners.some((p) => catalog.forceRls.has(p)));
          // A FK declared in this file is not in the catalog by column: any one to FORCE RLS counts.
          const localHazard = (tableRefs.get(table) ?? []).some(hazard);
          return fkHazard || localHazard ? [`${label} ${table}.${quoteIdent(name)}`] : [];
        }),
  );

  const operations = all.flatMap(({ kind, table, text }) =>
    [...text.matchAll(VALIDATION_OP)].flatMap(([, op, name]) => {
      const attach = /^ATTACH/i.test(op!);
      const label = attach ? 'attach partition' : 'validate constraint';
      // ALTER INDEX ... ATTACH PARTITION attaches an index; ALTER DOMAIN validates a CHECK.
      if ((attach && kind === 'alter-index') || (!attach && kind === 'alter-domain')) return [];
      if (kind !== 'alter-table' || table === null) return [`${label} ${UNRESOLVED}`];
      if (attach) {
        if (!catalog.tables.has(table) && !created.has(table)) return [`${label} ${UNRESOLVED}`];
        const refs = [
          ...(catalog.constraints.get(table)?.values() ?? []),
          ...(tableRefs.get(table) ?? []),
        ];
        return refs.some(hazard) ? [`${label} ${table}`] : [];
      }
      if (name === undefined) return [`${label} ${UNRESOLVED}`];
      const constraint = identName(name);
      const known = [catalog.constraints.get(table), declared.get(table)].filter((names) =>
        names?.has(constraint),
      );
      if (known.length === 0) return [`${label} ${UNRESOLVED}`];
      return known.some((names) => hazard(names?.get(constraint)))
        ? [`${label} ${table}.${quoteIdent(constraint)}`]
        : [];
    }),
  );
  return [...operations, ...columnTypes];
}

/** FkCatalog rows from pg_class / pg_constraint, as read by fkCatalogOf. */
interface FkCatalogRow {
  schema: string;
  table: string;
  force: boolean;
  conname: string | null;
  ref_schema: string | null;
  ref_table: string | null;
  /** FK only: the referencing columns, then the referenced columns. */
  columns: string[] | null;
  ref_columns: string[] | null;
}

function fkCatalogOf(rows: readonly FkCatalogRow[]): FkCatalog {
  const tables = new Set<string>();
  const forceRls = new Set<string>();
  const constraints = new Map<string, Map<string, string | null>>();
  const fkColumns = new Map<string, Map<string, string[]>>();
  const addFkColumns = (table: string, columns: string[] | null, partner: string) => {
    const byColumn = fkColumns.get(table) ?? new Map<string, string[]>();
    fkColumns.set(table, byColumn);
    for (const column of columns ?? [])
      byColumn.set(column, [...(byColumn.get(column) ?? []), partner]);
  };
  for (const row of rows) {
    const table = qualifiedKey(row.schema, row.table);
    tables.add(table);
    if (row.force) forceRls.add(table);
    if (row.conname === null) continue;
    const names = constraints.get(table) ?? new Map<string, string | null>();
    constraints.set(table, names);
    const ref =
      row.ref_schema === null || row.ref_table === null
        ? null
        : qualifiedKey(row.ref_schema, row.ref_table);
    names.set(row.conname, ref);
    if (ref === null) continue;
    addFkColumns(table, row.columns, ref);
    addFkColumns(ref, row.ref_columns, table);
  }
  return { tables, forceRls, constraints, fkColumns };
}

describe('migration SQL: foreign keys to FORCE RLS tables', () => {
  it('0044 validates the new nullable self-FK without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0044_s3_customer_profile_merge.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text);
    const fk = statements.findIndex((s) => s.includes('ADD CONSTRAINT "customers_merged_into_fk"'));
    expect(fk).toBeGreaterThan(0);
    expect(statements[fk - 1]?.trim()).toBe('REVOKE SELECT ON TABLE "customers" FROM spa_migrator');
    expect(statements[fk + 1]?.trim()).toBe('GRANT SELECT ON TABLE "customers" TO spa_migrator');
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security)/i,
    );
  });

  it('0056 validates the appointments FK to booking_links without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0056_s4_booking_links_holds.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text);
    const fk = statements.findIndex((s) =>
      s.includes('ADD CONSTRAINT "appointments_booking_link_fk"'),
    );
    expect(fk).toBeGreaterThan(0);
    expect(statements[fk - 1]?.trim()).toMatch(
      /REVOKE SELECT ON TABLE "appointments" FROM spa_migrator$/,
    );
    expect(statements[fk + 1]?.trim()).toMatch(
      /GRANT SELECT ON TABLE "appointments" TO spa_migrator$/,
    );
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security)/i,
    );
  });

  it('0057 validates the clinical note FK to appointments without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0057_s4_appointment_refs.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text);
    const fk = statements.findIndex((s) =>
      s.includes('ADD CONSTRAINT "customer_clinical_notes_appointment_fk"'),
    );
    expect(fk).toBeGreaterThan(0);
    expect(statements[fk - 1]?.trim()).toMatch(
      /REVOKE SELECT ON TABLE "customer_clinical_notes" FROM spa_migrator$/,
    );
    expect(statements[fk + 1]?.trim()).toMatch(
      /GRANT SELECT ON TABLE "customer_clinical_notes" TO spa_migrator$/,
    );
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security|BYPASSRLS)/i,
    );
    // Append-only table: the migration never rewrites rows.
    expect(text).not.toMatch(/\b(?:UPDATE|DELETE FROM)\s+"?customer_clinical_notes/i);
  });

  it('0064 validates the acknowledgement FK to users without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0064_s5_appointment_reminders.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text);
    const fk = statements.findIndex((s) =>
      s.includes('ADD CONSTRAINT "appointments_performer_ack_by_fk"'),
    );
    expect(fk).toBeGreaterThan(0);
    expect(statements[fk - 1]?.trim()).toMatch(
      /REVOKE SELECT ON TABLE "appointments" FROM spa_migrator$/,
    );
    expect(statements[fk + 1]?.trim()).toMatch(
      /GRANT SELECT ON TABLE "appointments" TO spa_migrator$/,
    );
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security|BYPASSRLS)/i,
    );
  });

  it('0070 validates the booking_links FK to campaigns without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0070_s6_booking_links_campaign.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text);
    const fk = statements.findIndex((s) =>
      s.includes('ADD CONSTRAINT "booking_links_campaign_fk"'),
    );
    expect(fk).toBeGreaterThan(0);
    expect(statements[fk - 1]?.trim()).toMatch(
      /REVOKE SELECT ON TABLE "booking_links" FROM spa_migrator$/,
    );
    expect(statements[fk + 1]?.trim()).toMatch(
      /GRANT SELECT ON TABLE "booking_links" TO spa_migrator$/,
    );
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security|BYPASSRLS)/i,
    );
  });

  it('0098 adds no FK to an existing table and changes no data', () => {
    // S15-14a: the new table's FKs are created with the (empty) table itself. No lookup backfill:
    // re-running S15-09 lookups would re-add deleted phone rows and reopen resolved conflicts.
    const text = readFileSync(
      new URL('../../db/migrations/0098_s15_customer_global_ids.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text).map((s) => s.trim());
    expect(statements.filter((s) => /^ALTER TABLE .* FOREIGN KEY/is.test(s))).toEqual([]);
    expect(statements.filter((s) => /^(?:UPDATE|INSERT|DELETE|DO)\b/i.test(s))).toEqual([]);
    expect(text).not.toMatch(/zalo_profile_lookups/);
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security|BYPASSRLS)/i,
    );
  });

  it('0099 documents rollback and stays safe in one transaction without data changes', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0099_s15_channel_contacts.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text).map((s) => s.trim());
    expect(text).toMatch(/^-- Rollback\b/m);
    expect(text).not.toMatch(/\bCONCURRENTLY\b/i);
    expect(statements.filter((s) => /^ALTER TABLE .* FOREIGN KEY/is.test(s))).toEqual([]);
    expect(statements.filter((s) => /^(?:UPDATE|INSERT|DELETE|DO)\b/i.test(s))).toEqual([]);
  });

  it('0118 documents rollback and stays safe in one transaction without data changes', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0118_s26_channel_avatars.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text).map((s) => s.trim());
    expect(text).toMatch(/^-- Rollback\b/m);
    expect(text).not.toMatch(/\bCONCURRENTLY\b/i);
    expect(statements.filter((s) => /^(?:UPDATE|INSERT|DELETE|DO)\b/i.test(s))).toEqual([]);
  });

  it('0145 validates its FKs without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0145_segment_upload.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text).map((s) => s.trim());
    const fk = statements.findIndex((s) => s.includes('"customer_imports_lookup_account_fk"'));
    expect(statements[fk + 1]).toContain('"customer_imports_segment_fk"');
    expect(statements[fk - 1]).toMatch(
      /REVOKE SELECT ON TABLE "customer_imports" FROM spa_migrator$/,
    );
    expect(statements[fk + 2]).toMatch(/GRANT SELECT ON TABLE "customer_imports" TO spa_migrator$/);
    expect(text).toMatch(/^-- Rollback\b/m);
  });

  it('0097 re-creates the campaign and recipient FKs without a FORCE RLS join', () => {
    const text = readFileSync(
      new URL('../../db/migrations/0097_s15_campaign_channel_accounts.sql', import.meta.url),
      'utf8',
    );
    const statements = sqlStatements(text).map((s) => s.trim());
    const at = (needle: string) => statements.findIndex((s) => s.includes(needle));
    const campaignFk = at('ADD CONSTRAINT "campaigns_channel_account_fk"');
    expect(campaignFk).toBeGreaterThan(0);
    expect(statements[campaignFk - 1]).toMatch(
      /REVOKE SELECT ON TABLE "campaigns" FROM spa_migrator$/,
    );
    expect(statements[campaignFk + 1]).toMatch(
      /GRANT SELECT ON TABLE "campaigns" TO spa_migrator$/,
    );
    const recipientFk = at('ADD CONSTRAINT "campaign_recipients_campaign_fk"');
    const setFk = at('ADD CONSTRAINT "campaign_recipients_campaign_account_fk"');
    expect(recipientFk).toBeGreaterThan(0);
    expect(setFk).toBe(recipientFk + 1);
    expect(statements[recipientFk - 1]).toMatch(
      /REVOKE SELECT ON TABLE "campaign_recipients" FROM spa_migrator$/,
    );
    expect(statements[setFk + 1]).toMatch(
      /GRANT SELECT ON TABLE "campaign_recipients" TO spa_migrator$/,
    );
    // The set is backfilled before the recipient FK to it is validated.
    expect(at('INSERT INTO public.campaign_channel_accounts')).toBeLessThan(recipientFk);
    // Tenants are enumerated from campaigns itself (complete, unlike tenant_domains or
    // platform_channel_health) under a temporary owner-only SELECT policy dropped in the same block.
    const backfillStart = text.indexOf('DO $backfill$');
    expect(backfillStart).toBeGreaterThan(0);
    const backfill = text.slice(backfillStart, text.indexOf('$backfill$;', backfillStart));
    const createPolicy = backfill.indexOf(
      'CREATE POLICY "s15_08a_backfill_enumerate" ON public.campaigns AS PERMISSIVE FOR SELECT TO spa_migrator USING (true);',
    );
    const dropPolicy = backfill.indexOf(
      'DROP POLICY "s15_08a_backfill_enumerate" ON public.campaigns;',
    );
    expect(createPolicy).toBeGreaterThan(0);
    expect(dropPolicy).toBeGreaterThan(createPolicy);
    expect(backfill.indexOf('FOREACH t IN ARRAY tenant_ids')).toBeGreaterThan(dropPolicy);
    expect(backfill).not.toMatch(/tenant_domains|platform_channel_health/);
    // Only the backfill block names the policy (the header comment aside): created and dropped once.
    expect(statements.filter((s) => s.includes('s15_08a_backfill_enumerate'))).toHaveLength(2);
    expect(text).not.toMatch(
      /(?:DISABLE ROW LEVEL SECURITY|NO FORCE ROW LEVEL SECURITY|SET row_security|BYPASSRLS)/i,
    );
  });

  const forceRls = new Set(['public.tenants', 'public.branches', 'app."Tenant Keys"']);
  it.each([
    {
      name: 'ALTER TABLE ... ADD CONSTRAINT',
      sql: 'ALTER TABLE "x" ADD CONSTRAINT "x_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id");',
      found: ['x_tenant_fk'],
    },
    {
      name: 'lower case, unquoted, multi-line',
      sql: 'alter table x\n  add constraint x_fk foreign key (tenant_id) references tenants (id);',
      found: ['x_fk'],
    },
    {
      name: 'inside CREATE TABLE',
      sql: 'CREATE TABLE "x" ("tenant_id" uuid, CONSTRAINT "x_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"));',
      found: [],
    },
    {
      name: 'ALTER TABLE FK to another table',
      sql: 'ALTER TABLE "x" ADD CONSTRAINT "x_b_fk" FOREIGN KEY ("b") REFERENCES "public"."tenants_x"("id");',
      found: [],
    },
    {
      name: 'ADD COLUMN ... REFERENCES',
      sql: 'ALTER TABLE x ADD COLUMN tenant_id uuid NOT NULL REFERENCES tenants(id);',
      found: ['column tenant_id'],
    },
    {
      name: 'ADD COLUMN IF NOT EXISTS, quoted, no column list',
      sql: 'ALTER TABLE "x" ADD COLUMN IF NOT EXISTS "tenant_id" uuid REFERENCES "tenants";',
      found: ['column tenant_id'],
    },
    {
      name: 'ADD without COLUMN, schema-qualified',
      sql: 'ALTER TABLE x ADD tenant_id uuid REFERENCES public.tenants (id) ON DELETE CASCADE;',
      found: ['column tenant_id'],
    },
    {
      name: 'FOREIGN KEY with no column list',
      sql: 'ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (tenant_id) REFERENCES tenants;',
      found: ['x_fk'],
    },
    {
      name: 'unnamed ADD FOREIGN KEY, quoted schema with spaces',
      sql: 'ALTER TABLE x ADD FOREIGN KEY (tenant_id) REFERENCES "public" . "tenants" ("id");',
      found: ['<unnamed>'],
    },
    {
      name: 'ALTER TABLE ADD COLUMN referencing another table',
      sql: 'ALTER TABLE x ADD COLUMN b uuid REFERENCES tenants_x(id);',
      found: [],
    },
    {
      name: 'REFERENCES tenants of another schema',
      sql: 'ALTER TABLE x ADD COLUMN b uuid REFERENCES other.tenants(id);',
      found: [],
    },
    {
      name: 'only in a comment',
      sql: '-- ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (t) REFERENCES tenants (id);\nSELECT 1;',
      found: [],
    },
    {
      name: 'ALTER TABLE ... REFERENCES branches',
      sql: 'ALTER TABLE "customers" ADD CONSTRAINT "customers_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id");',
      found: ['customers_branch_fk'],
    },
    {
      name: 'ADD COLUMN ... REFERENCES branches',
      sql: 'ALTER TABLE x ADD COLUMN branch_id uuid REFERENCES branches;',
      found: ['column branch_id'],
    },
    {
      name: 'FK to a table without FORCE RLS',
      sql: 'ALTER TABLE x ADD CONSTRAINT x_y_fk FOREIGN KEY (y) REFERENCES y (id);',
      found: [],
    },
    {
      name: 'inside a DO block',
      sql: 'DO $$ BEGIN\n  ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (t) REFERENCES tenants (id);\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $$;',
      found: ['x_fk'],
    },
    {
      name: 'inside a tagged DO block with a quoted semicolon, after another statement',
      sql: "SELECT ';';\nDO $do$ BEGIN RAISE NOTICE 'a;b'; ALTER TABLE x ADD b uuid REFERENCES public.branches(id); END $do$;",
      found: ['column b'],
    },
    {
      name: 'CREATE TABLE inside a DO block',
      sql: 'DO $$ BEGIN CREATE TABLE x (t uuid REFERENCES tenants (id)); END $$;',
      found: [],
    },
    {
      name: 'only in a block comment',
      sql: '/* ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (t) REFERENCES branches (id); */ SELECT 1;',
      found: [],
    },
    {
      name: 'FORCE RLS table outside public, quoted name with a space',
      sql: 'ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (t) REFERENCES app."Tenant Keys" (id);',
      found: ['x_fk'],
    },
    {
      name: 'same name, unquoted (folds to another table)',
      sql: 'ALTER TABLE x ADD CONSTRAINT x_fk FOREIGN KEY (t) REFERENCES app.tenant_keys (id);',
      found: [],
    },
    {
      name: 'dynamic REFERENCES target in a DO block',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE x ADD COLUMN b uuid REFERENCES ' || t; END $$;",
      found: ['column b'],
    },
  ])('alterTableFksTo: $name', ({ sql, found }) => {
    expect(alterTableFksTo(sql, forceRls)).toEqual(found);
  });

  // A catalog as fkCatalogOf builds it: tenants/branches FORCE RLS; parents with and without FKs.
  const fk = (
    schema: string,
    table: string,
    conname: string | null = null,
    ref: [string, string] | null = null,
    force = false,
    columns: [string[], string[]] | null = null,
  ): FkCatalogRow => ({
    schema,
    table,
    force,
    conname,
    ref_schema: ref?.[0] ?? null,
    ref_table: ref?.[1] ?? null,
    columns: columns?.[0] ?? null,
    ref_columns: columns?.[1] ?? null,
  });
  const tenantFk: [string[], string[]] = [
    ['tenant_id', 'tenant_id'],
    ['tenant_id', 'id'],
  ];
  const catalog = fkCatalogOf([
    fk('public', 'tenants', null, null, true),
    fk('public', 'branches', 'branches_tenant_fk', ['public', 'tenants'], true),
    fk('public', 'audit_logs', 'audit_logs_tenant_fk', ['public', 'tenants'], true, tenantFk),
    fk('public', 'audit_logs', 'audit_logs_actor_kind', null, true),
    fk('public', 'audit_logs', 'Audit_Mixed_fk', ['public', 'branches'], true),
    fk('public', 'Mixed Parent', 'mixed_fk', ['public', 'tenants']),
    fk('other', 'parent', 'other_parent_fk', ['public', 'tenants']),
    fk('public', 'plain'),
    fk('public', 'y'),
    fk('public', 'to_y', 'to_y_fk', ['public', 'y'], false, [['y_id'], ['id']]),
    fk('public', 'b'),
  ]);
  it.each([
    {
      name: 'ATTACH PARTITION to a parent with a catalog FK to tenants (no REFERENCES)',
      sql: "ALTER TABLE audit_logs ATTACH PARTITION audit_logs_2027_01 FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');",
      found: ['attach partition public.audit_logs'],
    },
    {
      name: 'ATTACH: lower case, ONLY, quoted and schema-qualified, multi-line',
      sql: 'alter table if exists only "public" . "audit_logs"\n  attach partition "public"."p" default;',
      found: ['attach partition public.audit_logs'],
    },
    {
      name: 'ATTACH: unquoted mixed case folds to lower case',
      sql: 'ALTER TABLE Public.Audit_Logs ATTACH PARTITION p DEFAULT;',
      found: ['attach partition public.audit_logs'],
    },
    {
      name: 'ATTACH: quoted case-sensitive parent',
      sql: 'ALTER TABLE "Mixed Parent" ATTACH PARTITION p DEFAULT;',
      found: ['attach partition public."Mixed Parent"'],
    },
    {
      name: 'ATTACH: parent in another schema with a FK to public.tenants',
      sql: 'ALTER TABLE other.parent ATTACH PARTITION other.p DEFAULT;',
      found: ['attach partition other.parent'],
    },
    {
      name: 'ATTACH: parent without FK',
      sql: 'ALTER TABLE plain ATTACH PARTITION p DEFAULT;',
      found: [],
    },
    {
      name: 'ATTACH: parent whose FK targets a table without FORCE RLS',
      sql: 'ALTER TABLE to_y ATTACH PARTITION p DEFAULT;',
      found: [],
    },
    {
      name: 'ATTACH: same-file parent created with REFERENCES tenants',
      sql: 'CREATE TABLE "p_new" ("tenant_id" uuid REFERENCES "public"."tenants"("id")) PARTITION BY LIST ("tenant_id");\nALTER TABLE p_new ATTACH PARTITION p_new_1 DEFAULT;',
      found: ['attach partition public.p_new'],
    },
    {
      name: 'ATTACH: same-file parent created without FK',
      sql: 'CREATE TABLE p_new (t uuid) PARTITION BY LIST (t);\nALTER TABLE p_new ATTACH PARTITION p_new_1 DEFAULT;',
      found: [],
    },
    {
      name: 'ATTACH: same-file FK added to the parent by ALTER TABLE ADD COLUMN',
      sql: 'ALTER TABLE plain ADD COLUMN b uuid REFERENCES branches;\nALTER TABLE plain ATTACH PARTITION p DEFAULT;',
      found: ['attach partition public.plain'],
    },
    {
      name: 'ATTACH: parent unknown to catalog and file',
      sql: 'ALTER TABLE nowhere ATTACH PARTITION p DEFAULT;',
      found: ['attach partition <unresolved>'],
    },
    {
      name: 'ATTACH: dynamic parent in a DO block',
      sql: "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ATTACH PARTITION p DEFAULT', 'audit_logs'); END $$;",
      found: ['attach partition <unresolved>'],
    },
    {
      name: 'ATTACH: dynamic schema-qualified parent does not resolve to its schema',
      sql: "DO $$ BEGIN EXECUTE format('ALTER TABLE public.%I ATTACH PARTITION p DEFAULT', 'plain'); END $$;",
      found: ['attach partition <unresolved>'],
    },
    {
      name: 'ATTACH: 0005 style, fixed parent and dynamic partition in a tagged function body',
      sql: "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$\nBEGIN\n\t-- ALTER TABLE plain ATTACH PARTITION x;\n\tEXECUTE format('ALTER TABLE public.audit_logs ATTACH PARTITION public.%I %s', part, bound);\nEND $fn$;",
      found: ['attach partition public.audit_logs'],
    },
    {
      name: 'ALTER INDEX ... ATTACH PARTITION (an index)',
      sql: 'ALTER INDEX audit_logs_idx ATTACH PARTITION audit_logs_2027_01_idx;',
      found: [],
    },
    {
      name: 'DETACH PARTITION',
      sql: 'ALTER TABLE audit_logs DETACH PARTITION audit_logs_2026_01;',
      found: [],
    },
    {
      name: 'CREATE TABLE ... PARTITION OF',
      sql: "CREATE TABLE audit_logs_2027_01 PARTITION OF audit_logs FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');",
      found: [],
    },
    {
      name: 'VALIDATE CONSTRAINT of a catalog FK to tenants',
      sql: 'ALTER TABLE "public"."audit_logs" VALIDATE CONSTRAINT "audit_logs_tenant_fk";',
      found: ['validate constraint public.audit_logs.audit_logs_tenant_fk'],
    },
    {
      name: 'VALIDATE CONSTRAINT of a quoted case-sensitive catalog FK',
      sql: 'ALTER TABLE audit_logs VALIDATE CONSTRAINT "Audit_Mixed_fk";',
      found: ['validate constraint public.audit_logs."Audit_Mixed_fk"'],
    },
    {
      name: 'VALIDATE CONSTRAINT: unquoted name folds to lower case (no such constraint)',
      sql: 'ALTER TABLE audit_logs VALIDATE CONSTRAINT Audit_Mixed_fk;',
      found: ['validate constraint <unresolved>'],
    },
    {
      name: 'VALIDATE CONSTRAINT of a catalog CHECK',
      sql: 'ALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_actor_kind;',
      found: [],
    },
    {
      name: 'VALIDATE CONSTRAINT of a catalog FK to a table without FORCE RLS',
      sql: 'ALTER TABLE to_y VALIDATE CONSTRAINT to_y_fk;',
      found: [],
    },
    {
      name: '0004 style: same-file NOT VALID CHECK then VALIDATE',
      sql: 'ALTER TABLE "plain" ADD CONSTRAINT "plain_kind" CHECK ("k" IN (\'a\')) NOT VALID;--> statement-breakpoint\nALTER TABLE "plain" VALIDATE CONSTRAINT "plain_kind";',
      found: [],
    },
    {
      name: 'same-file NOT VALID FK to tenants then VALIDATE',
      sql: 'ALTER TABLE plain ADD CONSTRAINT plain_fk FOREIGN KEY (t) REFERENCES tenants (id) NOT VALID;\nALTER TABLE plain VALIDATE CONSTRAINT plain_fk;',
      found: ['validate constraint public.plain.plain_fk'],
    },
    {
      name: 'same-file NOT VALID FK to a table without FORCE RLS then VALIDATE',
      sql: 'ALTER TABLE plain ADD CONSTRAINT plain_y_fk FOREIGN KEY (t) REFERENCES y (id) NOT VALID;\nALTER TABLE plain VALIDATE CONSTRAINT plain_y_fk;',
      found: [],
    },
    {
      name: 'same-file CHECK does not hide a catalog FK of the same name',
      sql: 'ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_tenant_fk CHECK (true) NOT VALID;\nALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_tenant_fk;',
      found: ['validate constraint public.audit_logs.audit_logs_tenant_fk'],
    },
    {
      name: 'two VALIDATE CONSTRAINT actions in one ALTER TABLE',
      sql: 'ALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_actor_kind, VALIDATE CONSTRAINT audit_logs_tenant_fk;',
      found: ['validate constraint public.audit_logs.audit_logs_tenant_fk'],
    },
    {
      name: 'VALIDATE CONSTRAINT of an unknown constraint',
      sql: 'ALTER TABLE plain VALIDATE CONSTRAINT nowhere_fk;',
      found: ['validate constraint <unresolved>'],
    },
    {
      name: 'VALIDATE CONSTRAINT in a tagged DO block with a quoted semicolon',
      sql: "SELECT ';';\nDO $v$ BEGIN RAISE NOTICE 'a;b'; ALTER TABLE public.audit_logs VALIDATE CONSTRAINT \"audit_logs_tenant_fk\"; END $v$;",
      found: ['validate constraint public.audit_logs.audit_logs_tenant_fk'],
    },
    {
      name: 'VALIDATE CONSTRAINT on a concatenated dynamic table',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident(t) || ' VALIDATE CONSTRAINT c'; END $$;",
      found: ['validate constraint <unresolved>'],
    },
    {
      name: 'VALIDATE CONSTRAINT text outside any ALTER TABLE',
      sql: "DO $$ DECLARE s text := 'VALIDATE CONSTRAINT audit_logs_tenant_fk'; BEGIN EXECUTE 'ALTER TABLE audit_logs ' || s; END $$;",
      found: ['validate constraint <unresolved>'],
    },
    {
      name: 'ALTER DOMAIN ... VALIDATE CONSTRAINT (a domain CHECK)',
      sql: 'ALTER DOMAIN phone VALIDATE CONSTRAINT phone_format;',
      found: [],
    },
    {
      name: 'only in comments',
      sql: '-- ALTER TABLE audit_logs ATTACH PARTITION p DEFAULT;\n/* ALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_tenant_fk; */ SELECT 1;',
      found: [],
    },
    {
      name: 'harmless statements',
      sql: 'SELECT 1;\nALTER TABLE audit_logs ALTER COLUMN action SET NOT NULL;\nALTER TABLE audit_logs DROP CONSTRAINT audit_logs_actor_kind;\nCREATE INDEX i ON plain (t);',
      found: [],
    },
    {
      name: 'concatenated table name: the literal ends on a full identifier',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE plain' || suffix || ' ATTACH PARTITION p DEFAULT'; END $$;",
      found: ['attach partition <unresolved>'],
    },
    {
      name: 'concatenated constraint name: the literal ends on a full identifier',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_actor_kind'||s; END $$;",
      found: ['validate constraint <unresolved>'],
    },
    {
      name: 'non-ASCII unquoted name is not truncated to its ASCII prefix',
      sql: 'ALTER TABLE bảng ATTACH PARTITION p DEFAULT;',
      found: ['attach partition <unresolved>'],
    },
    {
      name: 'JSON key after -> in a CHECK is not a column type change',
      sql: "ALTER TABLE audit_logs ADD CONSTRAINT json_kind CHECK (payload->'type' IS NOT NULL);",
      found: [],
    },
    {
      name: 'JSON key after ->> in a CHECK is not a column type change',
      sql: "ALTER TABLE audit_logs ADD CONSTRAINT json_kind CHECK (payload ->> 'type' = 'event');",
      found: [],
    },
    {
      name: 'JSONPath type method in a CHECK is not a column type change',
      sql: `ALTER TABLE audit_logs ADD CONSTRAINT json_kind CHECK (jsonb_path_exists(payload, '$ ? (@.type() == "object")'));`,
      found: [],
    },
    {
      name: 'JSON CHECK in the same ALTER TABLE does not hide a real column type change',
      sql: `ALTER TABLE audit_logs ADD CONSTRAINT json_kind CHECK (payload->'type' IS NOT NULL AND payload->>'type' = 'event' AND jsonb_path_exists(payload, '$ ? (@.type() == "object")')), ALTER COLUMN tenant_id TYPE text USING tenant_id::text;`,
      found: ['alter column type public.audit_logs.tenant_id'],
    },
    {
      name: 'bare dynamic TYPE literal is still a type change',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE audit_logs ALTER COLUMN ' || c || ' ' || 'TYPE' || ' text'; END $$;",
      found: ['alter column type <unresolved>'],
    },
    {
      name: 'ALTER COLUMN TYPE on the referencing column of a FK to tenants',
      sql: 'ALTER TABLE audit_logs ALTER COLUMN tenant_id TYPE text USING tenant_id::text;',
      found: ['alter column type public.audit_logs.tenant_id'],
    },
    {
      name: 'SET DATA TYPE on a referenced column of FORCE RLS tenants',
      sql: 'ALTER TABLE "public"."tenants" ALTER "id" SET DATA TYPE text;',
      found: ['alter column type public.tenants.id'],
    },
    {
      name: 'ALTER COLUMN TYPE in a DO block, after other actions',
      sql: 'DO $t$ BEGIN ALTER TABLE audit_logs ALTER COLUMN action SET NOT NULL, ALTER tenant_id TYPE uuid; END $t$;',
      found: ['alter column type public.audit_logs.tenant_id'],
    },
    {
      name: 'ALTER COLUMN TYPE on a column outside any FK',
      sql: 'ALTER TABLE audit_logs ALTER COLUMN action TYPE varchar(200);',
      found: [],
    },
    {
      name: 'ALTER COLUMN TYPE on a FK between tables without FORCE RLS',
      sql: 'ALTER TABLE to_y ALTER COLUMN y_id TYPE bigint;\nALTER TABLE y ALTER COLUMN id TYPE bigint;',
      found: [],
    },
    {
      name: 'ALTER COLUMN TYPE: same-file FK to tenants on the table',
      sql: 'ALTER TABLE plain ADD COLUMN t uuid REFERENCES tenants (id);\nALTER TABLE plain ALTER COLUMN t TYPE text;',
      found: ['alter column type public.plain.t'],
    },
    {
      name: 'ALTER COLUMN TYPE on an unknown table',
      sql: 'ALTER TABLE nowhere ALTER COLUMN a TYPE int;',
      found: ['alter column type <unresolved>'],
    },
    {
      name: 'ALTER COLUMN TYPE on a dynamic column',
      sql: "DO $$ BEGIN EXECUTE 'ALTER TABLE audit_logs ALTER COLUMN ' || c || ' TYPE text'; END $$;",
      found: ['alter column type <unresolved>'],
    },
    {
      name: 'ALTER COLUMN TYPE on a dynamic table',
      sql: "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id TYPE text', t); END $$;",
      found: ['alter column type <unresolved>'],
    },
  ])('fkValidationsTo: $name', ({ sql, found }) => {
    expect(fkValidationsTo(sql, catalog)).toEqual(found);
  });

  it('apps/api/db/migrations: no FK validated against a FORCE RLS table (except 0000, 0005, 0024)', async () => {
    const rows = (await onFreshConnection((q) =>
      q(`SELECT n.nspname AS schema, c.relname AS table, c.relforcerowsecurity AS force,
                k.conname, rn.nspname AS ref_schema, r.relname AS ref_table,
                CASE WHEN k.contype = 'f' THEN ARRAY(
                  SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, o)
                    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n ORDER BY u.o)
                END AS columns,
                CASE WHEN k.contype = 'f' THEN ARRAY(
                  SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(n, o)
                    JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.n ORDER BY u.o)
                END AS ref_columns
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_constraint k ON k.conrelid = c.oid
           LEFT JOIN pg_class r ON r.oid = k.confrelid AND k.contype = 'f'
           LEFT JOIN pg_namespace rn ON rn.oid = r.relnamespace
          WHERE c.relkind IN ('r', 'p')
            AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname NOT LIKE 'pg\\_%'`),
    )) as unknown as FkCatalogRow[];
    const catalog = fkCatalogOf(rows);
    expect([...catalog.forceRls]).toEqual(expect.arrayContaining(TABLES.map((t) => `public.${t}`)));
    // Both sides of the tenant FKs are known by column (ALTER COLUMN ... TYPE).
    expect(catalog.fkColumns.get('public.audit_logs')?.get('tenant_id')).toContain(
      'public.tenants',
    );
    expect(catalog.fkColumns.get('public.tenants')?.get('id')).toContain('public.branches');
    // The audit_logs FKs that 0005's ATTACH validates are visible to the detector.
    expect([...(catalog.constraints.get('public.audit_logs') ?? new Map()).values()]).toEqual(
      expect.arrayContaining(['public.tenants', 'public.outbox_events']),
    );
    const dir = new URL('../../db/migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(0);
    const found = Object.fromEntries(
      files.map((f) => {
        const text = readFileSync(new URL(f, dir), 'utf8');
        return [f, [...alterTableFksTo(text, catalog.forceRls), ...fkValidationsTo(text, catalog)]];
      }),
    );
    const unexpected = Object.entries(found).flatMap(([f, names]) =>
      names.filter((n) => !ALTER_FK_TO_FORCE_RLS_ALLOWED[f]?.includes(n)).map((n) => `${f}: ${n}`),
    );
    expect(unexpected).toEqual([]);
    // The exception list must not outlive what it exempts.
    for (const [f, names] of Object.entries(ALTER_FK_TO_FORCE_RLS_ALLOWED)) {
      expect(found[f]).toEqual(names);
    }
  });
});
