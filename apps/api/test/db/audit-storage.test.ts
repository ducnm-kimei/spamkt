// S0-07a: audit_logs (monthly partitions, append-only) and outbox_events as seen by spa_app, the
// role the API runs as (CLAUDE.md invariants 1 and 8). Owner-side guarantees (the append-only
// triggers stop spa_migrator too) are proven by the rollback-only SQL suite audit-owner.test.sql,
// which `make test` runs as spa_migrator in the migrate service; no migrator credential reaches
// Vitest. Table-level ACL, FORCE RLS and no-context checks of both parents are in migration.test.ts.
// spa_app can delete neither table's rows, so fixtures stay behind under random UUID v7 tenants that
// RLS hides from every other tenant; no test assumes an empty table.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { onFreshConnection, sqlState } from '../support/db.js';

const query = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));
const TENANT_EXPR = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

/** First instant (UTC) of the month `offset` months after the current UTC month. */
function utcMonth(offset: number, from = new Date()): Date {
  return new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + offset, 1));
}
const partitionName = (month: Date) =>
  `audit_logs_y${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
const boundLiteral = (month: Date) => `'${month.toISOString().slice(0, 10)} 00:00:00+00'`;

async function newTenant(): Promise<string> {
  const tenantId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa audit' });
  });
  return tenantId;
}

async function writeEvent(tx: Tx, tenantId: string, createdAt?: Date) {
  const [event] = await tx
    .insert(schema.outboxEvents)
    .values({ tenantId, eventType: 'role.updated', payloadVersion: 1, payload: { v: 1 } })
    .returning();
  const [audit] = await tx
    .insert(schema.auditLogs)
    .values({
      tenantId,
      outboxEventId: event!.id,
      actorKind: 'user',
      actorId: uuidv7(),
      action: 'role.updated',
      objectType: 'role',
      objectId: uuidv7(),
      before: { name: 'Sale' },
      after: { name: 'Sale cấp 2' },
      ip: '203.0.113.7',
      device: 'mobile',
      requestId: uuidv7(),
      ...(createdAt && { createdAt }),
    })
    .returning();
  return { event: event!, audit: audit! };
}

/** The partition (tableoid) holding the audit row `id`, read through the parent. */
async function partitionOf(tx: Tx, id: string): Promise<string> {
  const { rows } = await tx.execute<{ part: string }>(
    sql`SELECT tableoid::regclass::text AS part FROM audit_logs WHERE id = ${id}`,
  );
  return rows[0]!.part;
}

describe('audit storage (S0-07a)', () => {
  let tenantA: string;
  let tenantB: string;
  let a: Awaited<ReturnType<typeof writeEvent>>;

  beforeAll(async () => {
    tenantA = await newTenant();
    tenantB = await newTenant();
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

    it('partitions cover the current UTC month and the next three, with UTC month bounds', async () => {
      const rows = await onFreshConnection(async (q) => {
        await q("SET TimeZone = 'UTC'"); // deparse the bounds in UTC
        return q(
          `SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
             FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.audit_logs'::regclass ORDER BY 1`,
        );
      });
      const bounds = new Map(rows.map((r) => [r.name, r.bound]));
      for (const offset of [0, 1, 2, 3]) {
        const month = utcMonth(offset);
        expect(bounds.get(partitionName(month))).toBe(
          `FOR VALUES FROM (${boundLiteral(month)}) TO (${boundLiteral(utcMonth(offset + 1))})`,
        );
      }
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
            AND p.proname IN ('audit_logs_append_only', 'audit_logs_ensure_partitions')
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
    it('stores an outbox event and its audit row in the current UTC month partition', async () => {
      const rows = await withTenant(tenantA, async (tx) => ({
        audit: await tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.id, a.audit.id)),
        event: await tx
          .select()
          .from(schema.outboxEvents)
          .where(eq(schema.outboxEvents.id, a.event.id)),
        part: await partitionOf(tx, a.audit.id),
      }));
      expect(rows.audit).toEqual([a.audit]);
      expect(rows.audit[0]).toMatchObject({ outboxEventId: a.event.id, ip: '203.0.113.7' });
      expect(rows.event).toEqual([a.event]);
      expect(rows.event[0]!.publishedAt).toBeNull();
      expect(rows.part).toBe(partitionName(utcMonth(0, a.audit.createdAt)));
    });

    it('routes by UTC month at the exact boundary, whatever the session time zone', async () => {
      const next = utcMonth(1);
      const lastOfThisMonth = new Date(next.getTime() - 1);
      for (const timeZone of ['UTC', 'Asia/Ho_Chi_Minh', 'America/Los_Angeles']) {
        const parts = await withTenant(tenantA, async (tx) => {
          await tx.execute(sql`SELECT set_config('TimeZone', ${timeZone}, true)`);
          const before = await writeEvent(tx, tenantA, lastOfThisMonth);
          const after = await writeEvent(tx, tenantA, next);
          return [await partitionOf(tx, before.audit.id), await partitionOf(tx, after.audit.id)];
        });
        expect(parts).toEqual([partitionName(utcMonth(0)), partitionName(next)]);
      }
    });

    it('rejects a row outside the created months and rolls back the whole transaction', async () => {
      const marker = uuidv7();
      for (const createdAt of [utcMonth(120), new Date('2000-01-01T00:00:00Z')]) {
        const attempt = withTenant(tenantA, async (tx) => {
          await tx.insert(schema.outboxEvents).values({
            id: marker,
            tenantId: tenantA,
            eventType: 'role.updated',
            payloadVersion: 1,
            payload: {},
          });
          await writeEvent(tx, tenantA, createdAt);
        });
        expect(await sqlState(attempt)).toBe('23514'); // no partition of relation found for row
      }
      const left = await withTenant(tenantA, (tx) =>
        tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, marker)),
      );
      expect(left).toEqual([]);
    });

    it('rejects malformed rows (CHECK constraints)', async () => {
      const base = { tenantId: tenantA, outboxEventId: a.event.id, objectType: 'role' };
      const bad: Partial<typeof schema.auditLogs.$inferInsert>[] = [
        { actorKind: 'admin', action: 'role.updated' },
        { actorKind: 'user', action: 'role.updated' }, // a user actor needs actor_id
        { actorKind: 'system', action: 'Role Updated' },
        { actorKind: 'system', action: 'role.updated', before: ['x'] },
        { actorKind: 'system', action: 'role.updated', device: 'Mozilla/5.0 (iPhone)' },
      ];
      for (const values of bad) {
        const insert = withTenant(tenantA, (tx) =>
          tx.insert(schema.auditLogs).values({ ...base, actorKind: '', action: '', ...values }),
        );
        expect(await sqlState(insert)).toBe('23514');
      }
      const event = withTenant(tenantA, (tx) =>
        tx
          .insert(schema.outboxEvents)
          .values({ tenantId: tenantA, eventType: 'x', payloadVersion: 1, payload: [] }),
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
        tx
          .insert(schema.outboxEvents)
          .values({ tenantId: tenantA, eventType: 'role.updated', payloadVersion: 1, payload: {} }),
      );
      expect(await sqlState(event)).toBe('42501');
      const audit = withTenant(tenantB, (tx) =>
        tx.insert(schema.auditLogs).values({
          tenantId: tenantA,
          outboxEventId: a.event.id,
          actorKind: 'system',
          action: 'role.updated',
          objectType: 'role',
        }),
      );
      expect(await sqlState(audit)).toBe('42501');
    });

    it("tenant B cannot reference tenant A's outbox event (tenant-qualified FK)", async () => {
      const audit = withTenant(tenantB, (tx) =>
        tx.insert(schema.auditLogs).values({
          tenantId: tenantB,
          outboxEventId: a.event.id,
          actorKind: 'system',
          action: 'role.updated',
          objectType: 'role',
        }),
      );
      expect(await sqlState(audit)).toBe('23503');
    });
  });
});
