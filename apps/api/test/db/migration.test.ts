// Migrations 0000 (tenants, branches), 0001 (tenant_encryption_keys), 0002 (tenant_index_keys) and
// 0003 (outbox_events, audit_logs) as seen by spa_app, the role the API runs as, against the Compose
// Postgres that `make test` migrates first. Only spa_app credentials (DB_*) are used: no superuser or
// migrator fallback. Fixtures go through withTenant; catalog and bypass probes use the test-only
// short-lived connections of test/support/db.ts. The isolation suite is test/isolation.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7, version as uuidVersion } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onFreshConnection, sqlState } from '../support/db.js';

// audit_logs is the partitioned parent; its partitions are covered by test/db/audit-storage.test.ts.
const TABLES = [
  'tenants',
  'branches',
  'tenant_encryption_keys',
  'tenant_index_keys',
  'outbox_events',
  'audit_logs',
] as const;

describe('migrations 0000-0003: tenant tables', () => {
  const tenantId = uuidv7();
  let branchId: string;
  const query = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));

  beforeAll(async () => {
    // A populated table, so "missing context" cases cannot pass on a zero-row scan.
    branchId = await withTenant(tenantId, async (tx) => {
      await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa test' });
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
    // migrator credentials, so the key row and its tenant stay behind: a random UUID v7 tenant
    // that RLS hides from every other tenant. No test may assume an empty table.
    try {
      await withTenant(tenantId, async (tx) => {
        await tx.delete(schema.branches).where(eq(schema.branches.tenantId, tenantId));
      });
    } finally {
      await closeDatabase();
    }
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
  // spa_relay-only policies sit beside it (asserted in test/db/outbox-relay.test.ts).
  const TENANT_POLICY_ROLES: Partial<Record<(typeof TABLES)[number], string[]>> = {
    outbox_events: ['spa_app', 'spa_migrator'],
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
    const policies = await query(
      `SELECT p.polname FROM pg_policy p WHERE p.polrelid = to_regclass('public.' || $1)
        ORDER BY 1`,
      [table],
    );
    expect(policies.map((p) => p.polname)).toEqual(
      table === 'outbox_events'
        ? ['relay_mark_published', 'relay_read', 'tenant_isolation']
        : ['tenant_isolation'],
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
    tenants: CRUD,
    branches: CRUD,
    tenant_encryption_keys: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
    tenant_index_keys: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
    outbox_events: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
    audit_logs: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
  };
  const EXPECTED_ACL: Record<(typeof TABLES)[number], string> = {
    tenants: 'DELETE,INSERT,SELECT,UPDATE',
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

  // Grants to spa_relay (outbox_events only, migration 0006) are asserted in outbox-relay.test.ts.
  it.each(TABLES)('%s: explicit grants only (owner and spa_app), no PUBLIC', async (table) => {
    const rows = await query(
      `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
              string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS privileges
         FROM pg_class c, aclexplode(c.relacl) a
        WHERE c.oid = to_regclass('public.' || $1) AND a.grantee <> c.relowner
          AND a.grantee <> 'spa_relay'::regrole
        GROUP BY 1`,
      [table],
    );
    expect(rows).toEqual([{ grantee: 'spa_app', privileges: EXPECTED_ACL[table] }]);
  });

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

  it('rejects a tenant whose tenant_id differs from its id (CHECK)', async () => {
    const other = uuidv7();
    const insert = withTenant(tenantId, (tx) =>
      tx.insert(schema.tenants).values({ id: other, tenantId, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('23514');
  });

  it('rejects a branch of a tenant that does not exist (composite FK)', async () => {
    const missing = uuidv7();
    const insert = withTenant(missing, (tx) =>
      tx.insert(schema.branches).values({ tenantId: missing, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('23503');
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
// and is already applied.
const ALTER_FK_TO_FORCE_RLS_ALLOWED: Readonly<Record<string, string[]>> = {
  '0000_tenants_branches.sql': ['branches_tenant_fk'],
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

/** `REFERENCES <table>`, optionally quoted and schema-qualified: [schema, table]. */
const REFERENCES = /\bREFERENCES\s+(?:"?([\w$]+)"?\s*\.\s*)?"?([\w$]+)"?/gi;

/**
 * One entry per ALTER TABLE statement (top level or inside a dollar-quoted body) that references a
 * public table in `forceRls`: the constraint name, else `column <name>` for ADD COLUMN ...
 * REFERENCES, else `<unnamed>`.
 */
function alterTableFksTo(migrationSql: string, forceRls: ReadonlySet<string>): string[] {
  return sqlStatements(migrationSql).flatMap((fragment) => {
    const at = /\bALTER\s+TABLE\b/i.exec(fragment);
    if (!at) return [];
    const statement = fragment.slice(at.index);
    const hit = [...statement.matchAll(REFERENCES)].some(
      ([, schema, table]) =>
        (schema === undefined || schema.toLowerCase() === 'public') &&
        forceRls.has(table!.toLowerCase()),
    );
    if (!hit) return [];
    const constraint = /\bADD\s+CONSTRAINT\s+"?([\w$]+)"?/i.exec(statement)?.[1];
    const column =
      /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?(?!CONSTRAINT\b|FOREIGN\b)([\w$]+)"?\s+\w/i.exec(
        statement,
      )?.[1];
    return [constraint ?? (column ? `column ${column}` : '<unnamed>')];
  });
}

describe('migration SQL: foreign keys to FORCE RLS tables', () => {
  const forceRls = new Set(['tenants', 'branches']);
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
  ])('alterTableFksTo: $name', ({ sql, found }) => {
    expect(alterTableFksTo(sql, forceRls)).toEqual(found);
  });

  it('apps/api/db/migrations: no FK to a FORCE RLS table added with ALTER TABLE (except 0000)', async () => {
    const rows = await onFreshConnection((q) =>
      q(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relforcerowsecurity`),
    );
    const catalogForceRls = new Set(rows.map((r) => r.relname as string));
    expect([...catalogForceRls]).toEqual(expect.arrayContaining([...TABLES]));
    const dir = new URL('../../db/migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(0);
    const found = Object.fromEntries(
      files.map((f) => [
        f,
        alterTableFksTo(readFileSync(new URL(f, dir), 'utf8'), catalogForceRls),
      ]),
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
