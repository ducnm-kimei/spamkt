// S0-07a: audit_logs (monthly partitions, append-only) and outbox_events as seen by spa_app, the
// role the API runs as (CLAUDE.md invariants 1 and 8). Owner-side guarantees (the append-only
// triggers stop spa_migrator too) are proven by the rollback-only SQL suite audit-owner.test.sql,
// which `make test` runs as spa_migrator in the migrate service; no migrator credential reaches
// Vitest. Table-level ACL, FORCE RLS and no-context checks of both parents are in migration.test.ts.
// spa_app can delete neither table's rows, so fixtures stay behind under random UUID v7 tenants that
// RLS hides from every other tenant; no test assumes an empty table. spa_app's INSERT grant is per
// column and leaves out the server-set columns (audit created_at; outbox created_at, updated_at,
// published_at), so fixtures are written with insertRow, which names only the given columns:
// Drizzle insert() names every column and is denied. Expected partitions are always derived from
// the database (the row's created_at or now()), never from the test machine's clock; routing at UTC
// month boundaries and the coverage of current month + 3 are proven as spa_migrator, which may set
// created_at, in audit-owner.test.sql after re-running audit_logs_ensure_partitions(); rollover of
// future months through CREATE TABLE + ATTACH PARTITION (0005) in audit-partitions.test.sql.
import { eq, SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const query = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));
const TENANT_EXPR = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

/** First instant (UTC) of the month `offset` months after the UTC month of `from`. */
function utcMonth(offset: number, from: Date): Date {
  return new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + offset, 1));
}
const partitionName = (month: Date) =>
  `audit_logs_y${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
const boundLiteral = (month: Date) => `'${month.toISOString().slice(0, 10)} 00:00:00+00'`;

type Values = Record<string, unknown>;

/** INSERT naming only the given (snake_case) columns; JSON values are passed as JSON text. */
function insertRow(tx: Tx, table: 'audit_logs' | 'outbox_events', values: Values) {
  const columns = Object.keys(values);
  const params = columns.map((c) => {
    const value = values[c];
    if (value instanceof SQL || value instanceof Date || value === null) return value;
    return typeof value === 'object' ? JSON.stringify(value) : value;
  });
  return tx.execute(
    sql`INSERT INTO ${sql.identifier(table)} (${sql.join(
      columns.map((c) => sql.identifier(c)),
      sql`, `,
    )}) VALUES (${sql.join(
      params.map((v) => (v instanceof SQL ? v : sql`${v}`)),
      sql`, `,
    )})`,
  );
}

const eventValues = (tenantId: string, id = uuidv7()): Values => ({
  id,
  tenant_id: tenantId,
  event_type: 'role.updated',
  payload_version: 1,
  payload: { v: 1 },
});

/** One outbox event and its audit row (same id, as AuditWriter will write them), read back. */
async function writeEvent(tx: Tx, tenantId: string, audit: Values = {}) {
  const id = uuidv7();
  await insertRow(tx, 'outbox_events', eventValues(tenantId, id));
  await insertRow(tx, 'audit_logs', {
    id,
    tenant_id: tenantId,
    outbox_event_id: id,
    actor_kind: 'user',
    actor_id: uuidv7(),
    action: 'role.updated',
    object_type: 'role',
    object_id: uuidv7(),
    before: { name: 'Sale' },
    after: { name: 'Sale cấp 2' },
    ip: '203.0.113.7',
    device: 'mobile',
    request_id: uuidv7(),
    ...audit,
  });
  const [event] = await tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, id));
  const [row] = await tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.id, id));
  return { event: event!, audit: row! };
}

describe('audit storage (S0-07a)', () => {
  let tenantA: string;
  let tenantB: string;
  let a: Awaited<ReturnType<typeof writeEvent>>;

  beforeAll(async () => {
    tenantA = await createTestTenant();
    tenantB = await createTestTenant();
    a = await withTenant(tenantA, (tx) => writeEvent(tx, tenantA));
  });

  afterAll(async () => {
    await closeDatabase();
  });

  describe('catalog', () => {
    it('audit_logs is range-partitioned on created_at, with no DEFAULT partition', async () => {
      const rows = await query(
        `SELECT pg_get_partkeydef(t.partrelid) AS key, t.partdefid::int AS default_partition
           FROM pg_partitioned_table t WHERE t.partrelid = 'public.audit_logs'::regclass`,
      );
      expect(rows).toEqual([{ key: 'RANGE (created_at)', default_partition: 0 }]);
    });

    it('every partition is bounded by exactly the UTC month its name says; months are contiguous', async () => {
      const rows = await onFreshConnection(async (q) => {
        await q("SET TimeZone = 'UTC'"); // deparse the bounds in UTC
        return q(
          `SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
             FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.audit_logs'::regclass ORDER BY 1`,
        );
      });
      // Derived from what exists (current month + 3 at migrate time, possibly earlier months), so a
      // database migrated in an earlier month passes; coverage of now() + 3 is in the SQL suite.
      expect(rows.length).toBeGreaterThanOrEqual(4);
      const months = rows.map((r) => {
        const [, year, month] = /^audit_logs_y(\d{4})m(\d{2})$/.exec(r.name as string) ?? [];
        return new Date(Date.UTC(Number(year), Number(month) - 1, 1));
      });
      months.forEach((month, i) => {
        expect(rows[i]!.bound).toBe(
          `FOR VALUES FROM (${boundLiteral(month)}) TO (${boundLiteral(utcMonth(1, month))})`,
        );
        if (i > 0) expect(month).toEqual(utcMonth(1, months[i - 1]!));
      });
    });

    it('every partition: owner spa_migrator, ENABLE + FORCE RLS, exact tenant policy, no grants', async () => {
      const rows = await query(
        `SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relkind AS kind,
                c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                (SELECT json_agg(json_build_object('name', p.polname, 'cmd', p.polcmd,
                          'permissive', p.polpermissive, 'roles', p.polroles::regrole[]::text[],
                          'using', pg_get_expr(p.polqual, p.polrelid),
                          'check', pg_get_expr(p.polwithcheck, p.polrelid)))
                   FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
                ARRAY(SELECT pg_get_userbyid(a.grantee) || ':' || a.privilege_type
                        FROM aclexplode(c.relacl) a WHERE a.grantee <> c.relowner) AS grants
           FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'public.audit_logs'::regclass ORDER BY 1`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const row of rows) {
        expect(row).toEqual({
          name: expect.stringMatching(/^audit_logs_y\d{4}m(0[1-9]|1[0-2])$/) as unknown,
          owner: 'spa_migrator',
          kind: 'r',
          rls: true,
          force: true,
          policies: [
            {
              name: 'tenant_isolation',
              cmd: '*',
              permissive: true,
              roles: ['-'], // PUBLIC
              using: TENANT_EXPR,
              check: TENANT_EXPR,
            },
          ],
          grants: [],
        });
      }
    });

    it('spa_app has no privilege at all on any partition (rows are reached through the parent)', async () => {
      const rows = await query(
        `SELECT c.relname AS name, p AS privilege FROM pg_inherits i
           JOIN pg_class c ON c.oid = i.inhrelid,
                unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) AS p
          WHERE i.inhparent = 'public.audit_logs'::regclass
            AND (has_table_privilege('spa_app', c.oid, p)
                 OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                     AND has_any_column_privilege('spa_app', c.oid, p)))`,
      );
      expect(rows).toEqual([]);
    });

    it('append-only triggers: UPDATE/DELETE row trigger and TRUNCATE guard on parent and partitions', async () => {
      const rows = await query(
        `SELECT c.relname AS rel, t.tgname AS name, pg_get_triggerdef(t.oid) AS def,
                t.tgenabled AS enabled, p.proname AS fn, p.prosecdef AS definer
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE (c.oid = 'public.audit_logs'::regclass OR c.oid IN (
                  SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.audit_logs'::regclass))
            AND NOT t.tgisinternal ORDER BY 1, 2`,
      );
      const rels = [...new Set(rows.map((r) => r.rel as string))];
      expect(rels).toContain('audit_logs');
      expect(rels.length).toBeGreaterThanOrEqual(5);
      for (const rel of rels) {
        expect(rows.filter((r) => r.rel === rel)).toEqual([
          {
            rel,
            name: 'audit_logs_append_only',
            def: `CREATE TRIGGER audit_logs_append_only BEFORE DELETE OR UPDATE ON public.${rel} FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only()`,
            enabled: 'O',
            fn: 'audit_logs_append_only',
            definer: false,
          },
          {
            rel,
            name: 'audit_logs_no_truncate',
            def: `CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.${rel} FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_append_only()`,
            enabled: 'O',
            fn: 'audit_logs_append_only',
            definer: false,
          },
          {
            // S1-16c (migration 0024): only the owner role may write actor_kind 'platform'.
            rel,
            name: 'audit_logs_platform_actor',
            def: `CREATE TRIGGER audit_logs_platform_actor BEFORE INSERT ON public.${rel} FOR EACH ROW EXECUTE FUNCTION audit_logs_platform_actor()`,
            enabled: 'O',
            fn: 'audit_logs_platform_actor',
            definer: false,
          },
        ]);
      }
    });

    it('audit functions: invoker rights, no EXECUTE for spa_app or PUBLIC', async () => {
      const rows = await query(
        `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer,
                has_function_privilege('spa_app', p.oid, 'EXECUTE') AS app_execute,
                ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END
                        FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grants
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
            AND p.proname IN ('audit_logs_append_only', 'audit_logs_ensure_partitions',
                              'audit_logs_maintenance', 'audit_logs_month_bound',
                              'audit_logs_partition_runway')
          ORDER BY 1`,
      );
      expect(rows).toEqual([
        { fn: 'audit_logs_append_only()', definer: false, app_execute: false, grants: [] },
        {
          fn: 'audit_logs_ensure_partitions(date)',
          definer: false,
          app_execute: false,
          grants: [],
        },
        {
          // S0-07c daily job, bound helper and monitoring query: migrator only, like ensure.
          fn: 'audit_logs_maintenance(integer,boolean)',
          definer: false,
          app_execute: false,
          grants: [],
        },
        { fn: 'audit_logs_month_bound(date)', definer: false, app_execute: false, grants: [] },
        {
          fn: 'audit_logs_partition_runway(timestamp with time zone)',
          definer: false,
          app_execute: false,
          grants: [],
        },
      ]);
    });

    it('tenant-leading keys; audit references the tenant-qualified outbox identity (NO ACTION)', async () => {
      const rows = await query(
        `SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def
           FROM pg_constraint
          WHERE conrelid IN ('public.audit_logs'::regclass, 'public.outbox_events'::regclass)
            AND contype IN ('p', 'u', 'f') ORDER BY 1, 2`,
      );
      expect(rows).toEqual([
        {
          rel: 'audit_logs',
          conname: 'audit_logs_outbox_event_fk',
          def: 'FOREIGN KEY (tenant_id, outbox_event_id) REFERENCES outbox_events(tenant_id, id)',
        },
        {
          rel: 'audit_logs',
          conname: 'audit_logs_pkey',
          def: 'PRIMARY KEY (tenant_id, created_at, id)',
        },
        {
          rel: 'audit_logs',
          conname: 'audit_logs_tenant_fk',
          def: 'FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)',
        },
        { rel: 'outbox_events', conname: 'outbox_events_pkey', def: 'PRIMARY KEY (id)' },
        {
          rel: 'outbox_events',
          conname: 'outbox_events_tenant_fk',
          def: 'FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)',
        },
        {
          rel: 'outbox_events',
          conname: 'outbox_events_tenant_id_id_key',
          def: 'UNIQUE (tenant_id, id)',
        },
      ]);
    });
  });

  describe('spa_app writes', () => {
    it('stores an outbox event and its audit row with server time, in the partition of now() (UTC)', async () => {
      const rows = await withTenant(tenantA, async (tx) => {
        const written = await writeEvent(tx, tenantA);
        const { rows: server } = await tx.execute<Values>(sql`
          SELECT l.tableoid::regclass::text AS part,
                 'audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM') AS expected,
                 l.created_at = now() AND e.created_at = now() AND e.updated_at = now() AS server_time
            FROM audit_logs l JOIN outbox_events e ON e.id = l.outbox_event_id
           WHERE l.id = ${written.audit.id}`);
        const audit = await tx
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.id, a.audit.id));
        return { written, server, audit };
      });
      expect(rows.server).toHaveLength(1);
      expect(rows.server[0]!.part).toBe(rows.server[0]!.expected);
      expect(rows.server[0]!.server_time).toBe(true);
      expect(rows.written.audit).toMatchObject({ outboxEventId: rows.written.event.id });
      expect(rows.written.event.publishedAt).toBeNull();
      expect(rows.audit).toEqual([a.audit]);
      expect(a.audit).toMatchObject({ outboxEventId: a.event.id, ip: '203.0.113.7' });
    });

    // Review of #89: spa_app must not backdate an audit row into an earlier partition (or forge its
    // time), nor insert an outbox event as already published. Each case also rolls back the outbox
    // event written earlier in the same transaction.
    it.each([
      ['audit_logs.created_at (now)', 'audit_logs', { created_at: new Date() }],
      ['audit_logs.created_at (backdated)', 'audit_logs', { created_at: new Date('2026-01-01') }],
      ['audit_logs.created_at (DEFAULT)', 'audit_logs', { created_at: sql`DEFAULT` }],
      ['outbox_events.published_at', 'outbox_events', { published_at: new Date() }],
      ['outbox_events.created_at', 'outbox_events', { created_at: new Date('2026-01-01') }],
      ['outbox_events.updated_at', 'outbox_events', { updated_at: new Date() }],
    ] as const)('spa_app cannot supply %s (42501)', async (_name, table, extra) => {
      const marker = uuidv7();
      const attempt = withTenant(tenantA, async (tx) => {
        await insertRow(tx, 'outbox_events', eventValues(tenantA, marker));
        if (table === 'outbox_events') {
          await insertRow(tx, table, { ...eventValues(tenantA), ...extra });
        } else {
          await writeEvent(tx, tenantA, extra);
        }
      });
      expect(await sqlState(attempt)).toBe('42501');
      const left = await withTenant(tenantA, (tx) =>
        tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, marker)),
      );
      expect(left).toEqual([]);
    });

    it('Drizzle insert() is denied on both tables (it names every column, server-set ones too)', async () => {
      const event = withTenant(tenantA, (tx) =>
        tx
          .insert(schema.outboxEvents)
          .values({ tenantId: tenantA, eventType: 'role.updated', payloadVersion: 1, payload: {} }),
      );
      expect(await sqlState(event)).toBe('42501');
      const audit = withTenant(tenantA, (tx) =>
        tx.insert(schema.auditLogs).values({
          id: a.event.id,
          tenantId: tenantA,
          outboxEventId: a.event.id,
          actorKind: 'system',
          action: 'role.updated',
          objectType: 'role',
        }),
      );
      expect(await sqlState(audit)).toBe('42501');
    });

    it('rejects malformed rows (CHECK constraints)', async () => {
      const bad: Values[] = [
        { actor_kind: 'admin', action: 'role.updated' },
        { actor_kind: 'user', action: 'role.updated' }, // a user actor needs actor_id
        { actor_kind: 'system', action: 'Role Updated' },
        { actor_kind: 'system', action: 'role.updated', before: ['x'] },
        { actor_kind: 'system', action: 'role.updated', device: 'Mozilla/5.0 (iPhone)' },
        { actor_kind: 'system', action: 'role.updated', id: uuidv7() }, // id <> outbox_event_id
      ];
      for (const values of bad) {
        const insert = withTenant(tenantA, (tx) =>
          insertRow(tx, 'audit_logs', {
            id: a.event.id,
            tenant_id: tenantA,
            outbox_event_id: a.event.id,
            object_type: 'role',
            ...values,
          }),
        );
        expect(await sqlState(insert)).toBe('23514');
      }
      const event = withTenant(tenantA, (tx) =>
        insertRow(tx, 'outbox_events', { ...eventValues(tenantA), event_type: 'x', payload: [] }),
      );
      expect(await sqlState(event)).toBe('23514');
    });
  });

  describe('append-only for spa_app', () => {
    const ownA = () => eq(schema.auditLogs.tenantId, tenantA);
    it.each([
      [
        'UPDATE audit_logs',
        (tx: Tx) => tx.update(schema.auditLogs).set({ action: 'role.deleted' }).where(ownA()),
      ],
      [
        'no-op UPDATE audit_logs',
        (tx: Tx) => tx.execute(sql`UPDATE audit_logs SET action = action`),
      ],
      ['DELETE audit_logs', (tx: Tx) => tx.delete(schema.auditLogs).where(ownA())],
      ['TRUNCATE audit_logs', (tx: Tx) => tx.execute(sql`TRUNCATE audit_logs`)],
      [
        'UPDATE outbox_events',
        (tx: Tx) => tx.update(schema.outboxEvents).set({ publishedAt: new Date() }),
      ],
      ['DELETE outbox_events', (tx: Tx) => tx.delete(schema.outboxEvents)],
      ['TRUNCATE outbox_events', (tx: Tx) => tx.execute(sql`TRUNCATE outbox_events`)],
    ])('%s is denied (42501)', async (_name, statement) => {
      expect(await sqlState(withTenant(tenantA, (tx) => statement(tx)))).toBe('42501');
    });

    it.each(['SELECT 1 FROM %I', 'UPDATE %I SET action = action', 'DELETE FROM %I', 'TRUNCATE %I'])(
      'direct partition statement `%s` is denied (42501)',
      async (template) => {
        const part = partitionName(utcMonth(0, a.audit.createdAt));
        const text = template.replace('%I', `"${part}"`);
        const state = await onFreshConnection(async (q) => {
          await q('BEGIN');
          await q("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
          return sqlState(q(text));
        });
        expect(state).toBe('42501');
      },
    );

    it('the rows are unchanged afterwards', async () => {
      const [row] = await withTenant(tenantA, (tx) =>
        tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.id, a.audit.id)),
      );
      expect(row).toEqual(a.audit);
    });
  });

  describe('tenant isolation', () => {
    it("tenant B sees none of tenant A's audit or outbox rows", async () => {
      const seen = await withTenant(tenantB, async (tx) => ({
        audit: await tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.id, a.audit.id)),
        event: await tx
          .select()
          .from(schema.outboxEvents)
          .where(eq(schema.outboxEvents.id, a.event.id)),
        all: await tx.execute<{ n: number }>(
          sql`SELECT (SELECT count(*) FROM audit_logs WHERE tenant_id <> ${tenantB})::int
                   + (SELECT count(*) FROM outbox_events WHERE tenant_id <> ${tenantB})::int AS n`,
        ),
      }));
      expect(seen.audit).toEqual([]);
      expect(seen.event).toEqual([]);
      expect(seen.all.rows).toEqual([{ n: 0 }]);
    });

    it("tenant B cannot write rows with tenant A's tenant_id (WITH CHECK)", async () => {
      const event = withTenant(tenantB, (tx) =>
        insertRow(tx, 'outbox_events', eventValues(tenantA)),
      );
      expect(await sqlState(event)).toBe('42501');
      const audit = withTenant(tenantB, (tx) =>
        insertRow(tx, 'audit_logs', {
          id: a.event.id,
          tenant_id: tenantA,
          outbox_event_id: a.event.id,
          actor_kind: 'system',
          action: 'role.updated',
          object_type: 'role',
        }),
      );
      expect(await sqlState(audit)).toBe('42501');
    });

    it("tenant B cannot reference tenant A's outbox event (tenant-qualified FK)", async () => {
      const audit = withTenant(tenantB, (tx) =>
        insertRow(tx, 'audit_logs', {
          id: a.event.id,
          tenant_id: tenantB,
          outbox_event_id: a.event.id,
          actor_kind: 'system',
          action: 'role.updated',
          object_type: 'role',
        }),
      );
      expect(await sqlState(audit)).toBe('23503');
    });
  });
});
