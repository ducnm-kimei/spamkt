// S7-15c: customer exports use real HTTP, sessions, RLS and permission grants.
import {
  customerExportDownloadSchema,
  customerExportStatusSchema,
  jobEnvelopeSchema,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  auditLogs,
  branches,
  customerAssignees,
  customerExports,
  customerIdentities,
  customers,
  customerTagDefs,
  customerTags,
  outboxEvents,
  rolePermissions,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  createCustomerExportHandlers,
  CUSTOMER_EXPORT_HEADERS,
} from '../../src/modules/customer/customer-export.job.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor } from '../../src/platform/queue/index.js';
import { ExportStorage } from '../../src/platform/storage/export-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { Redis } from 'ioredis';
import { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../src/app.module.js';
import { createLogger } from '@spamkt/logger';
import type { AddressInfo } from 'node:net';
import { discover } from '../support/permission-driver.js';
import {
  createCustomerExportFixture,
  exportMembersAt,
  exportMembersInBranch,
} from './customer-export.fixture.js';
import { codeOf, config, json, openSession, type Server } from '../support/session-http.js';
import { send } from '../support/http.js';

type ExportFixture = Awaited<ReturnType<typeof createCustomerExportFixture>>;
type Actor = { readonly host: string; readonly token: string };

let server: Server;
const storage = new ExportStorage(config);
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
const hosts = new Map<string, string>();
const logs: string[] = [];
const httpConfig = {
  ...config,
  ...(config.storage === undefined
    ? {}
    : { storage: { ...config.storage, publicEndpoint: config.storage.endpoint } }),
};

async function totals(fixture: ExportFixture) {
  return withTenant(fixture.tenantId, async (tx) => ({
    requests: (await tx.select().from(customerExports)).length,
    audits: (await tx.select().from(auditLogs).where(eq(auditLogs.action, 'customer.exported')))
      .length,
    jobs: (await tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')))
      .length,
  }));
}

async function storedRequest(fixture: ExportFixture, id: string) {
  return withTenant(
    fixture.tenantId,
    async (tx) => (await tx.select().from(customerExports).where(eq(customerExports.id, id)))[0]!,
  );
}

async function creatorActor(fixture: ExportFixture): Promise<Actor> {
  const host = `customer-export-${uuidv7()}.spa.localhost`;
  hosts.set(host, fixture.tenantId);
  const session = await openSession(fixture.tenantId, fixture.creatorId);
  return { host, token: session.token };
}

async function fixtureActor(options?: Parameters<typeof createCustomerExportFixture>[0]) {
  const fixture = await createCustomerExportFixture(options);
  return { fixture, actor: await creatorActor(fixture) };
}

async function anotherActor(fixture: ExportFixture): Promise<Actor> {
  const userId = uuidv7();
  await withTenant(fixture.tenantId, async (tx) => {
    await lockRbacRevision(tx);
    await tx.insert(users).values({
      id: userId,
      tenantId: fixture.tenantId,
      fullName: 'Another export user',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    const assignments = await tx
      .select({ roleId: userBranchRoles.roleId, branchId: userBranchRoles.branchId })
      .from(userBranchRoles)
      .where(
        and(
          eq(userBranchRoles.tenantId, fixture.tenantId),
          eq(userBranchRoles.userId, fixture.creatorId),
        ),
      );
    await tx
      .insert(userBranchRoles)
      .values(
        assignments.map((assignment) => ({ tenantId: fixture.tenantId, userId, ...assignment })),
      );
  });
  const host = `customer-export-other-${uuidv7()}.spa.localhost`;
  hosts.set(host, fixture.tenantId);
  const session = await openSession(fixture.tenantId, userId);
  return { host, token: session.token };
}

function request(actor: Actor, method: 'GET' | 'POST', path: string, body?: unknown) {
  return send(server.port, method, `${actor.host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(method === 'POST' || body !== undefined ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}

async function acceptedExport(actor: Actor) {
  const reply = await request(actor, 'POST', '/customers/exports', {});
  expect(reply.status, reply.text).toBe(202);
  return customerExportStatusSchema.parse(json(reply.text));
}

function problemOf(text: string) {
  const body = json(text);
  delete body.requestId;
  return body;
}

async function expectNoStore(reply: { headers: Record<string, string | string[] | undefined> }) {
  expect(reply.headers['cache-control']).toBe('no-store');
}

beforeAll(async () => {
  const app = await createApp(
    httpConfig,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts.get((req.headers.host ?? '').split(':', 1)[0]!)!,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);

afterAll(async () => {
  await server?.app.close();
  storage.onModuleDestroy();
  redis.disconnect();
  await closeDatabase();
});

describe('POST /customers/exports', () => {
  it('mounts every export route with customer.export instead of the customer profile permission', () => {
    const routes = discover(server.app).filter((row) => row.route.includes('/customers/exports'));
    expect(routes.map((row) => row.route).sort()).toEqual([
      'GET /customers/exports/:id',
      'GET /customers/exports/:id/download',
      'POST /customers/exports',
    ]);
    for (const row of routes)
      expect(row).toMatchObject({ permission: 'customer.export', access: 'permission' });
  });

  it('accepts an authorized creator with an empty strict filter', async () => {
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0],
      exportBranchIndexes: [0],
    });

    const reply = await request(actor, 'POST', '/customers/exports', {});

    expect(reply.status, reply.text).toBe(202);
    await expectNoStore(reply);
    const created = customerExportStatusSchema.parse(json(reply.text));
    expect(created).toMatchObject({
      status: 'pending',
      format: 'xlsx',
      rowCount: 0,
      completedAt: null,
      fileExpiresAt: null,
      failureCode: null,
    });
    const stored = await withTenant(fixture.tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(customerExports)
        .where(eq(customerExports.id, created.id));
      const [audit] = await tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.action, 'customer.exported'), eq(auditLogs.objectId, created.id)));
      const jobs = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.eventType, 'queue.job'));
      return { row, audit, jobs };
    });
    expect(stored.row).toMatchObject({
      id: created.id,
      createdBy: fixture.creatorId,
      status: 'pending',
      format: 'xlsx',
      filter: {},
      branchIds: [fixture.branchIds[0]],
      fullPhone: false,
      rowCount: 0,
    });
    expect(stored.audit).toMatchObject({
      actorKind: 'user',
      actorId: fixture.creatorId,
      action: 'customer.exported',
      objectId: created.id,
    });
    expect(stored.audit?.after).toEqual({
      format: 'xlsx',
      rowCount: 0,
      branchIds: [fixture.branchIds[0]],
      fields: ['name', 'phone', 'tags', 'tier', 'stage', 'source', 'created_at', 'assignees'],
      fullPhone: false,
    });
    const jobs = stored.jobs
      .map((event) => jobEnvelopeSchema.parse(event.payload))
      .filter((job) => job.type === 'customer.export' && job.jobId === created.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toEqual({ exportId: created.id });
  }, 60_000);

  it.each([
    { permissions: ['customer.view'] as const, label: 'customer.export' },
    { permissions: ['customer.export'] as const, label: 'customer.view' },
  ])(
    'returns 403 when the creator lacks $label',
    async ({ permissions }) => {
      const { actor } = await fixtureActor({ permissions });

      const reply = await request(actor, 'POST', '/customers/exports', {});

      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      for (const suffix of ['', '/download']) {
        expect(codeOf(await request(actor, 'GET', `/customers/exports/${uuidv7()}${suffix}`))).toBe(
          '403 PERMISSION_DENIED',
        );
      }
    },
    60_000,
  );

  it('returns 404 for a requested branch outside an assigned-only customer.view scope', async () => {
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0],
      exportBranchIndexes: [0],
      permissionScopes: { 'customer.view': 'assigned' },
    });

    const reply = await request(actor, 'POST', '/customers/exports', {
      branchIds: [fixture.branchIds[1]],
    });

    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    await expectNoStore(reply);
  }, 60_000);

  it('returns 404 for an explicitly requested branch outside a branch-scoped export grant', async () => {
    const { fixture, actor } = await fixtureActor({ branchCount: 2 });
    const before = await totals(fixture);
    const reply = await request(actor, 'POST', '/customers/exports', {
      branchIds: [fixture.branchIds[1]],
    });
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    expect(await totals(fixture)).toEqual(before);
  });

  it('returns 404 for a body branch outside the branch-wide view/export intersection', async () => {
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0],
      permissionScopes: { 'customer.view': 'branch', 'customer.export': 'all' },
    });
    const before = await totals(fixture);
    const reply = await request(actor, 'POST', '/customers/exports', {
      branchIds: [fixture.branchIds[1]],
    });
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    await expectNoStore(reply);
    expect(await totals(fixture)).toEqual(before);
  });

  it.each(['customer.view', 'customer.export'] as const)(
    'rechecks functional permission %s after revocation',
    async (permissionKey) => {
      const { fixture, actor } = await fixtureActor();
      const status = await acceptedExport(actor);

      await withTenant(fixture.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx
          .delete(rolePermissions)
          .where(
            and(
              eq(rolePermissions.tenantId, fixture.tenantId),
              eq(rolePermissions.permissionKey, permissionKey),
            ),
          );
      });

      for (const suffix of ['', '/download']) {
        const reply = await request(actor, 'GET', `/customers/exports/${status.id}${suffix}`);
        expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      }
      expect(codeOf(await request(actor, 'POST', '/customers/exports', {}))).toBe(
        '403 PERMISSION_DENIED',
      );
    },
  );

  it.each(['customer.view', 'customer.export'] as const)(
    'hides status and download when %s no longer covers every snapshot branch',
    async (permissionKey) => {
      const { fixture, actor } = await fixtureActor({
        branchCount: 2,
        assignedBranchIndexes: [0],
        permissionScopes: { 'customer.view': 'all', 'customer.export': 'all' },
      });
      const status = await acceptedExport(actor);

      await withTenant(fixture.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx
          .update(rolePermissions)
          .set({ scope: 'branch' })
          .where(
            and(
              eq(rolePermissions.tenantId, fixture.tenantId),
              eq(rolePermissions.permissionKey, permissionKey),
            ),
          );
      });

      for (const suffix of ['', '/download']) {
        const reply = await request(actor, 'GET', `/customers/exports/${status.id}${suffix}`);
        expect(codeOf(reply)).toBe('404 NOT_FOUND');
      }
    },
    60_000,
  );

  it('denies status to an inactive creator', async () => {
    const { fixture, actor } = await fixtureActor();
    const status = await acceptedExport(actor);

    await withTenant(fixture.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx
        .update(users)
        .set({ status: 'disabled', disabledAt: sql`now()` })
        .where(eq(users.id, fixture.creatorId));
    });

    for (const suffix of ['', '/download']) {
      const reply = await request(actor, 'GET', `/customers/exports/${status.id}${suffix}`);
      expect(codeOf(reply)).toBe('401 AUTH_UNAUTHENTICATED');
    }
  }, 60_000);

  it.each([
    { q: 'private search' },
    { fullPhone: true },
    { fullPhone: false },
    { fields: ['name', 'phone', 'branch_name'] },
    { format: 'csv' },
    { format: 'xlsx' },
    { cursor: 'private search' },
    { limit: 10 },
    { recipient: uuidv7() },
    { customerId: uuidv7() },
    { importId: uuidv7() },
    { zaloId: 'private search' },
    { branchIds: [] },
    { tagId: ['not-a-uuid'] },
    { arbitrary: 'private search' },
  ])(
    'rejects unsupported export input keys',
    async (body) => {
      const { actor } = await fixtureActor();

      const reply = await request(actor, 'POST', '/customers/exports', body);

      expect(codeOf(reply)).toBe('400 BAD_REQUEST');
      expect(reply.text).not.toContain('private search');
    },
    60_000,
  );

  it('accepts five requests in a Vietnam-local day and rejects the sixth', async () => {
    const { fixture, actor } = await fixtureActor({ createExport: false });

    for (let index = 0; index < 5; index++) {
      await acceptedExport(actor);
    }
    const sixth = await request(actor, 'POST', '/customers/exports', {});
    expect(codeOf(sixth)).toBe('409 EXPORT_LIMIT');
    expect(await totals(fixture)).toEqual({ requests: 5, audits: 5, jobs: 5 });
  }, 60_000);

  it('serializes concurrent requests so no more than five are accepted in a day', async () => {
    const { fixture, actor } = await fixtureActor({ createExport: false });

    const replies = await Promise.all(
      Array.from({ length: 6 }, () => request(actor, 'POST', '/customers/exports', {})),
    );
    expect(replies.filter((reply) => reply.status === 202)).toHaveLength(5);
    expect(replies.filter((reply) => codeOf(reply) === '409 EXPORT_LIMIT')).toHaveLength(1);
    expect(await totals(fixture)).toEqual({ requests: 5, audits: 5, jobs: 5 });
  }, 60_000);

  it.each([
    { view: 'all', export: 'all', expected: 3 },
    { view: 'all', export: 'branch', expected: 2 },
    { view: 'branch', export: 'all', expected: 2 },
  ] as const)(
    'snapshots real branches in $view view intersected with $export export',
    async ({ view, export: exportScope, expected }) => {
      const { fixture, actor } = await fixtureActor({
        branchCount: 3,
        assignedBranchIndexes: [0, 1],
        permissionScopes: { 'customer.view': view, 'customer.export': exportScope },
        beforeExport: async (tx, context) => {
          const members = context.branchIds.map((branchId) => [uuidv7(), branchId] as const);
          await tx.insert(customers).values(
            members.map(([id]) => ({
              id,
              tenantId: context.tenantId,
              source: 'manual' as const,
            })),
          );
          // S15-06b (ADR 0003 M6): membership of each customer's branch.
          await exportMembersAt(tx, context, members);
        },
      });
      const status = await acceptedExport(actor);
      const row = await storedRequest(fixture, status.id);
      expect(status.rowCount).toBe(expected);
      expect([...row.branchIds].sort()).toEqual(fixture.branchIds.slice(0, expected).sort());
    },
  );

  it('intersects body branches with the current customer-list query selection', async () => {
    const { fixture, actor } = await fixtureActor({
      branchCount: 3,
      permissionScopes: { 'customer.view': 'all', 'customer.export': 'all' },
    });
    const reply = await request(
      actor,
      'POST',
      `/customers/exports?branchIds=${fixture.branchIds[1]}`,
      { branchIds: fixture.branchIds.slice(0, 2) },
    );
    expect(reply.status, reply.text).toBe(202);
    expect(
      (await storedRequest(fixture, customerExportStatusSchema.parse(json(reply.text)).id))
        .branchIds,
    ).toEqual([fixture.branchIds[1]]);
    const before = await totals(fixture);
    const denied = await request(
      actor,
      'POST',
      `/customers/exports?branchIds=${fixture.branchIds[2]}`,
      { branchIds: fixture.branchIds.slice(0, 2) },
    );
    expect(codeOf(denied)).toBe('404 NOT_FOUND');
    expect(await totals(fixture)).toEqual(before);
  });

  it('never invents a branch for an empty, foreign or archived authorized domain', async () => {
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0, 1],
      permissionScopes: { 'customer.view': 'all', 'customer.export': 'all' },
    });
    const foreign = await createCustomerExportFixture();
    for (const branchId of [foreign.branchIds[0]!, uuidv7()]) {
      expect(
        codeOf(await request(actor, 'POST', '/customers/exports', { branchIds: [branchId] })),
      ).toBe('404 NOT_FOUND');
    }
    await withTenant(fixture.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx
        .update(branches)
        .set({ status: 'archived', archivedAt: new Date() })
        .where(eq(branches.id, fixture.branchIds[0]!));
    });
    const before = await totals(fixture);
    expect(
      codeOf(
        await request(actor, 'POST', '/customers/exports', { branchIds: [fixture.branchIds[0]] }),
      ),
    ).toBe('404 NOT_FOUND');
    expect(await totals(fixture)).toEqual(before);
  });

  it('normalizes duplicated filters and counts the exact unmerged list set without join duplication', async () => {
    const tags = [uuidv7(), uuidv7()];
    const ids = Array.from({ length: 9 }, () => uuidv7());
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0, 1],
      beforeExport: async (tx, context) => {
        await tx.insert(customerTagDefs).values(
          tags.map((id, i) => ({
            id,
            tenantId: context.tenantId,
            name: `Tag ${i}`,
            color: 'rose' as const,
          })),
        );
        await tx.insert(customers).values(
          ids.map((id, i) => ({
            id,
            tenantId: context.tenantId,
            fullName: `Export filtered ${i}`,
            source: i === 2 ? ('booking' as const) : ('manual' as const),
            tier: i === 3 ? ('new' as const) : ('vip' as const),
            stage: i === 4 ? ('consulting' as const) : ('dormant' as const),
          })),
        );
        await tx.insert(customerTags).values(
          ids
            .filter((_, i) => i !== 5)
            .flatMap((customerId) =>
              tags.map((tagId) => ({
                tenantId: context.tenantId,
                customerId,
                tagId,
                createdBy: context.creatorId,
              })),
            ),
        );
        await tx.insert(customerAssignees).values(
          ids
            .filter((_, i) => i !== 6)
            .map((customerId) => ({
              tenantId: context.tenantId,
              customerId,
              userId: context.creatorId,
              kind: 'sale' as const,
            })),
        );
        // S15-06b (ADR 0003 M6): membership of each customer's branch.
        await exportMembersAt(
          tx,
          context,
          ids.map((id, i) => [id, context.branchIds[i === 7 ? 1 : 0]!] as const),
        );
        await tx.execute(
          sql`UPDATE customers SET merged_into_id=${ids[0]}, merged_at=now() WHERE id=${ids[8]}`,
        );
      },
    });
    const reply = await request(actor, 'POST', '/customers/exports', {
      source: 'manual',
      tier: 'vip',
      stage: 'dormant',
      tagId: [tags[1]!.toUpperCase(), tags[0], tags[1]],
      assigneeUserId: fixture.creatorId.toUpperCase(),
      branchIds: [fixture.branchIds[0]!.toUpperCase(), fixture.branchIds[0]],
    });
    expect(reply.status, reply.text).toBe(202);
    const status = customerExportStatusSchema.parse(json(reply.text));
    expect(status.rowCount).toBe(2);
    expect((await storedRequest(fixture, status.id)).filter).toEqual({
      source: 'manual',
      tier: 'vip',
      stage: 'dormant',
      tagId: [...tags].sort(),
      assigneeUserId: fixture.creatorId,
      branchIds: [fixture.branchIds[0]],
    });
  });

  it('rolls back the provisional request and writes no audit or job when more than 20000 rows match', async () => {
    const { fixture, actor } = await fixtureActor({
      createExport: false,
      beforeExport: async (tx, context) => {
        await tx.execute(sql`
        INSERT INTO customers (id,tenant_id,source)
        SELECT gen_random_uuid(),${context.tenantId}::uuid,'manual'
        FROM generate_series(1,20001)`);
        // S15-06b (ADR 0003 M6): membership of the branch for all 20001 customers.
        await exportMembersInBranch(tx, context, context.branchIds[0]!);
      },
    });
    const before = await totals(fixture);
    expect(codeOf(await request(actor, 'POST', '/customers/exports', {}))).toBe('409 EXPORT_LIMIT');
    expect(await totals(fixture)).toEqual(before);
    const empty = await request(actor, 'POST', '/customers/exports', { source: 'booking' });
    expect(empty.status, empty.text).toBe(202);
    expect(customerExportStatusSchema.parse(json(empty.text)).rowCount).toBe(0);
  }, 60_000);

  it('counts pending and failed requests from Vietnam midnight, not UTC midnight or a rolling 24 hours', async () => {
    const { fixture, actor } = await fixtureActor({ createExport: false });
    await withTenant(fixture.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_exports
        (id,tenant_id,created_by,status,format,filter,branch_ids,full_phone,row_count,created_at,completed_at,failure_code)
        SELECT gen_random_uuid(),${fixture.tenantId}::uuid,${fixture.creatorId}::uuid,
          CASE WHEN i=2 THEN 'failed' ELSE 'pending' END,'xlsx','{}'::jsonb,ARRAY[${fixture.branchIds[0]}::uuid],false,0,
          (date_trunc('day',now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')
            + CASE WHEN i=0 THEN interval '-1 microsecond' ELSE interval '0 seconds' END,
          CASE WHEN i=2 THEN now() ELSE NULL END,CASE WHEN i=2 THEN 'storage_failed' ELSE NULL END
        FROM generate_series(0,4) AS i`);
    });
    await acceptedExport(actor);
    expect(codeOf(await request(actor, 'POST', '/customers/exports', {}))).toBe('409 EXPORT_LIMIT');
    expect(await totals(fixture)).toEqual({ requests: 6, audits: 1, jobs: 1 });
  });

  it('rolls back request, actual audit and queue event if the audit writer fails', async () => {
    const { fixture, actor } = await fixtureActor();
    const before = await totals(fixture);
    const writer = server.app.get(AuditWriter);
    const failure = vi.spyOn(writer, 'record').mockImplementationOnce(async () => {
      throw new Error('synthetic export audit failure');
    });
    try {
      expect((await request(actor, 'POST', '/customers/exports', {})).status).toBe(500);
      expect(await totals(fixture)).toEqual(before);
    } finally {
      failure.mockRestore();
    }
  });
});

describe('GET /customers/exports/:id', () => {
  it('returns only the creator status and normalizes uppercase UUIDs', async () => {
    const { fixture, actor } = await fixtureActor();

    const reply = await request(
      actor,
      'GET',
      `/customers/exports/${fixture.exportId.toUpperCase()}`,
    );

    expect(reply.status, reply.text).toBe(200);
    await expectNoStore(reply);
    const status = customerExportStatusSchema.parse(json(reply.text));
    expect(status).toMatchObject({ id: fixture.exportId, status: 'pending', format: 'xlsx' });
    expect(Object.keys(status).sort()).toEqual(
      [
        'id',
        'status',
        'format',
        'rowCount',
        'createdAt',
        'completedAt',
        'fileExpiresAt',
        'failureCode',
      ].sort(),
    );
    const malformed = await request(actor, 'GET', '/customers/exports/not-a-uuid');
    expect(codeOf(malformed)).toBe('404 NOT_FOUND');
    await expectNoStore(malformed);
  }, 60_000);
});

describe('GET /customers/exports/:id/download', () => {
  it('does not download a pending export', async () => {
    const { fixture, actor } = await fixtureActor();

    const reply = await request(actor, 'GET', `/customers/exports/${fixture.exportId}/download`);

    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    await expectNoStore(reply);
  }, 60_000);

  it('issues a short-lived creator URL whose MinIO response is no-store and an XLSX attachment', async () => {
    const { fixture, actor } = await fixtureActor();
    const objectKey = storage.exportKey(fixture.tenantId, fixture.exportId);
    const completedAt = new Date();
    const fileExpiresAt = new Date(completedAt.getTime() + 60 * 60 * 1000);
    await storage.putObject(fixture.tenantId, objectKey, Uint8Array.of(0x50, 0x4b, 0x03, 0x04));

    try {
      await withTenant(fixture.tenantId, (tx) =>
        tx
          .update(customerExports)
          .set({
            status: 'ready',
            fileKey: objectKey,
            completedAt,
            fileExpiresAt,
          })
          .where(eq(customerExports.id, fixture.exportId)),
      );
      const reply = await request(actor, 'GET', `/customers/exports/${fixture.exportId}/download`);

      expect(reply.status, reply.text).toBe(200);
      await expectNoStore(reply);
      const download = customerExportDownloadSchema.parse(json(reply.text));
      const ttl = Date.parse(download.expiresAt) - Date.now();
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300_000);
      expect(Date.parse(download.expiresAt)).toBeLessThanOrEqual(fileExpiresAt.getTime());
      const object = await fetch(download.url);
      expect(object.status).toBe(200);
      expect(object.headers.get('cache-control')).toContain('no-store');
      expect(object.headers.get('content-type')).toContain(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      expect(object.headers.get('content-disposition')).toContain('attachment');
      await object.arrayBuffer();
      const otherCreator = await anotherActor(fixture);
      expect(
        codeOf(
          await request(otherCreator, 'GET', `/customers/exports/${fixture.exportId}/download`),
        ),
      ).toBe('404 NOT_FOUND');
    } finally {
      await storage.deleteObject(fixture.tenantId, objectKey);
    }
  }, 60_000);

  it('hides status and download from another creator and a foreign tenant identically', async () => {
    const { fixture } = await fixtureActor();
    await withTenant(fixture.tenantId, (tx) =>
      tx
        .update(customerExports)
        .set({
          status: 'ready',
          fileKey: storage.exportKey(fixture.tenantId, fixture.exportId),
          completedAt: sql`now()`,
          fileExpiresAt: sql`now() + interval '1 hour'`,
        })
        .where(eq(customerExports.id, fixture.exportId)),
    );
    const otherCreator = await anotherActor(fixture);
    const { actor: foreignActor } = await fixtureActor();
    const paths = [
      `/customers/exports/${fixture.exportId}`,
      `/customers/exports/${fixture.exportId}/download`,
    ];

    for (const path of paths) {
      const misses = await Promise.all([
        request(otherCreator, 'GET', path),
        request(foreignActor, 'GET', path),
      ]);
      for (const reply of misses) {
        expect(codeOf(reply)).toBe('404 NOT_FOUND');
        await expectNoStore(reply);
      }
      expect(problemOf(misses[0]!.text)).toEqual(problemOf(misses[1]!.text));
    }
  }, 60_000);

  it.each(['expired', 'deleted', 'running', 'failed', 'subsecond'] as const)(
    'does not issue a URL for %s files',
    async (state) => {
      const { fixture, actor } = await fixtureActor();
      await withTenant(fixture.tenantId, (tx) =>
        tx
          .update(customerExports)
          .set({
            status:
              state === 'running'
                ? 'running'
                : state === 'failed'
                  ? 'failed'
                  : state === 'deleted'
                    ? 'expired'
                    : 'ready',
            fileKey: storage.exportKey(fixture.tenantId, fixture.exportId),
            fileExpiresAt:
              state === 'subsecond'
                ? sql`now() + interval '0.8 second'`
                : state === 'expired' || state === 'deleted'
                  ? sql`now() - interval '1 second'`
                  : sql`now() + interval '1 hour'`,
            fileDeletedAt: state === 'deleted' ? sql`now()` : null,
            completedAt: state === 'running' ? null : sql`now() - interval '1 hour'`,
            failureCode: state === 'failed' ? 'storage_failed' : null,
          })
          .where(eq(customerExports.id, fixture.exportId)),
      );
      const reply = await request(actor, 'GET', `/customers/exports/${fixture.exportId}/download`);
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      await expectNoStore(reply);
    },
  );

  it('caps a signed URL at the remaining lifetime of a soon-expiring file', async () => {
    const { fixture, actor } = await fixtureActor();
    await withTenant(fixture.tenantId, (tx) =>
      tx
        .update(customerExports)
        .set({
          status: 'ready',
          fileKey: storage.exportKey(fixture.tenantId, fixture.exportId),
          completedAt: sql`now()`,
          fileExpiresAt: sql`now() + interval '45 seconds'`,
        })
        .where(eq(customerExports.id, fixture.exportId)),
    );
    const row = await storedRequest(fixture, fixture.exportId);
    const reply = await request(
      actor,
      'GET',
      `/customers/exports/${fixture.exportId.toUpperCase()}/download`,
    );
    expect(reply.status, reply.text).toBe(200);
    const body = customerExportDownloadSchema.parse(json(reply.text));
    expect(Number(new URL(body.url).searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(45);
    expect(Date.parse(body.expiresAt)).toBeLessThanOrEqual(row.fileExpiresAt!.getTime());
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('uses the same 404 for wrong-branch snapshots, malformed ids and unknown ids', async () => {
    const { fixture, actor } = await fixtureActor({ branchCount: 2, exportBranchIndexes: [0, 1] });
    for (const suffix of ['', '/download']) {
      const replies = [];
      for (const id of [fixture.exportId, uuidv7(), 'not-a-uuid'])
        replies.push(await request(actor, 'GET', `/customers/exports/${id}${suffix}`));
      for (const reply of replies) {
        expect(codeOf(reply)).toBe('404 NOT_FOUND');
        expect(problemOf(reply.text)).toEqual(problemOf(replies[0]!.text));
      }
    }
  });

  it('exports through the actual job to MinIO and keeps sensitive contents out of API, audit, job and logs', async () => {
    const literal = '=HYPERLINK("https://example.test","Export cell")';
    const customerId = uuidv7();
    const { fixture, actor } = await fixtureActor({
      branchCount: 2,
      assignedBranchIndexes: [0, 1],
      beforeExport: async (tx, context) => {
        await tx.insert(customers).values({
          id: customerId,
          tenantId: context.tenantId,
          source: 'manual',
          fullName: literal,
          address: 'EXPORT_ADDRESS_MARKER',
          customFields: { private: 'EXPORT_NOTE_MARKER' },
        });
        // S15-06b (ADR 0003 M6): membership of the customer's branch.
        await exportMembersAt(tx, context, [[customerId, context.branchIds[0]!]]);
        await exportMembersAt(tx, context, [[customerId, context.branchIds[1]!]]);
        await tx.insert(customerIdentities).values({
          id: uuidv7(),
          tenantId: context.tenantId,
          customerId,
          kind: 'phone',
          value: '+84912345678',
          valueBidx: randomBytes(32),
        });
      },
    });
    const startLogs = logs.length;
    const status = await acceptedExport(actor);
    const event = await withTenant(fixture.tenantId, async (tx) => {
      const events = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.eventType, 'queue.job'));
      return events.find((candidate) => {
        const payload = candidate.payload as { jobId?: string; type?: string };
        return payload.jobId === status.id && payload.type === 'customer.export';
      })!;
    });
    await jobProcessor(
      'maintenance',
      createCustomerExportHandlers({ storage, redis }),
      createJobLogger('warn', new Writable({ write: (_chunk, _encoding, done) => done() })),
    )({
      data: event.payload,
      timestamp: Date.now(),
      attemptsMade: 0,
      opts: { attempts: 1 },
      moveToDelayed: async () => {},
    });
    const row = await storedRequest(fixture, status.id);
    expect(row.status).toBe('ready');
    try {
      const statusReply = await request(actor, 'GET', `/customers/exports/${status.id}`);
      expect(statusReply.status, statusReply.text).toBe(200);
      expect(customerExportStatusSchema.parse(json(statusReply.text)).rowCount).toBe(1);
      const downloadReply = await request(actor, 'GET', `/customers/exports/${status.id}/download`);
      expect(downloadReply.status, downloadReply.text).toBe(200);
      const download = customerExportDownloadSchema.parse(json(downloadReply.text));
      const object = await fetch(download.url);
      expect(object.status).toBe(200);
      const workbook = await readXlsx(new Uint8Array(await object.arrayBuffer()), {
        headers: CUSTOMER_EXPORT_HEADERS,
      });
      expect(workbook.rows).toHaveLength(1);
      expect(workbook.rows[0]!.cells[0]).toEqual({ text: literal, kind: 'text' });
      expect(workbook.rows[0]!.cells[1]).toEqual({ text: '09xx xxx 678', kind: 'text' });
      expect(workbook.rows[0]!.cells.map((cell) => cell.text)).toEqual([
        literal,
        '09xx xxx 678',
        '',
        'new',
        'consulting',
        'manual',
        expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u),
        '',
      ]);
      const publicData = await withTenant(fixture.tenantId, async (tx) => ({
        audits: await tx.select().from(auditLogs),
        events: await tx.select().from(outboxEvents),
      }));
      const captured =
        JSON.stringify(publicData) +
        JSON.stringify(status) +
        statusReply.text +
        logs.slice(startLogs).join('\n');
      for (const secret of [
        literal,
        '+84912345678',
        '0912345678',
        'EXPORT_ADDRESS_MARKER',
        'EXPORT_NOTE_MARKER',
        row.fileKey!,
      ])
        expect(captured).not.toContain(secret);
      expect(captured).not.toContain(download.url);
      for (const key of ['fileKey', 'filter', 'url', 'phone', 'fullName']) {
        expect(Object.keys(json(statusReply.text))).not.toContain(key);
        expect(
          Object.keys(
            publicData.audits.find((audit) => audit.objectId === status.id)!.after as object,
          ),
        ).not.toContain(key);
      }
      expect(await storedRequest(fixture, status.id)).not.toHaveProperty('url');
    } finally {
      if (row.fileKey !== null) await storage.deleteObject(fixture.tenantId, row.fileKey);
    }
  }, 60_000);

  it('returns fixed 503 STORAGE_UNAVAILABLE and commits no request when object storage is absent', async () => {
    const { fixture, actor } = await fixtureActor();
    const { storage: ignoredStorage, ...withoutStorage } = config;
    void ignoredStorage;
    const app = await createApp(
      withoutStorage,
      createLogger('warn', { write: () => undefined }),
      [],
      { tenantResolver: { resolve: async () => fixture.tenantId } },
    );
    await app.listen(0, '127.0.0.1');
    try {
      const port = (app.getHttpServer().address() as AddressInfo).port;
      const before = await totals(fixture);
      const reply = await send(port, 'POST', `${actor.host}:${port}`, '/customers/exports', {
        lines: [['authorization', `Bearer ${actor.token}`]],
        body: '{}',
      });
      expect(codeOf(reply)).toBe('503 STORAGE_UNAVAILABLE');
      expect(await totals(fixture)).toEqual(before);
    } finally {
      await app.close();
    }
  }, 60_000);
});
