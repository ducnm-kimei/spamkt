import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { zaloQrKey } from '@spamkt/shared';
import { branches, users, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditError } from '../../src/modules/audit/audit-entry.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { ChannelAccountService } from '../../src/modules/channel/channel-account.service.js';
import { ChannelQrReader, CHANNEL_REDIS_OPTIONS } from '../../src/modules/channel/channel-qr.js';
import { findActiveChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { connection, message } from '../support/core-ingest.js';
import { onGatewayConnection } from '../support/db.js';

const redis = new Redis({ ...connection, ...CHANNEL_REDIS_OPTIONS });
redis.on('error', () => undefined);
const keys = new Set<string>();
const reader = new ChannelQrReader(redis);
const service = (limit = 1, audit = new AuditWriter(), qr = reader) =>
  new ChannelAccountService(
    audit,
    {
      channel: { accountsPerBranch: limit, ingest: { maxAttempts: 5, concurrency: 4 } },
    },
    qr,
  );
async function fixture() {
  const tenantId = await createTestTenant(`Channel service ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: `Owner ${userId}`, email: `${userId}@spa.vn` });
    const roles = await seedSystemRoles(tx, tenantId);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId, userId, roleId: roles.owner, branchId: null });
  });
  return { tenantId, branchId, userId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const connect = (a: Fixture, s = service()) => s.connect(a, { branchId: a.branchId });
async function records(a: Fixture, id: string) {
  return withTenant(a.tenantId, async (tx) => ({
    commands: (
      await tx.execute<{ payload: unknown; payload_version: number; created_at: string }>(sql`
      SELECT payload, payload_version, created_at::text FROM outbox_events
      WHERE tenant_id = ${a.tenantId} AND event_type = 'channel_account.command' AND payload->>'channelAccountId' = ${id}
    `)
    ).rows,
    audits: (
      await tx.execute<{
        action: string;
        actor_kind: string;
        actor_id: string;
        object_type: string;
        before: unknown;
        after: unknown;
        created_at: string;
        event_created_at: string;
        event_type: string;
      }>(sql`
      SELECT a.action, a.actor_kind, a.actor_id, a.object_type, a.before, a.after, a.created_at::text, e.created_at::text AS event_created_at, e.event_type
      FROM audit_logs a JOIN outbox_events e ON e.id = a.outbox_event_id AND e.tenant_id = a.tenant_id
      WHERE a.tenant_id = ${a.tenantId} AND a.object_id = ${id}
    `)
    ).rows,
  }));
}
async function fails(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(AppException);
  expect(error).toMatchObject({ code });
  expect((error as AppException).getStatus()).toBe(status);
}
async function put(id: string, value: unknown) {
  const key = zaloQrKey(id);
  keys.add(key);
  await redis.set(key, typeof value === 'string' ? value : JSON.stringify(value), 'PX', 60000);
}
afterAll(async () => {
  try {
    if (keys.size) await redis.del(...keys);
  } finally {
    redis.disconnect();
    await closeDatabase();
  }
});

describe('ChannelAccountService', () => {
  it('connects with command and audit in the same transaction', async () => {
    const a = await fixture();
    const row = await connect(a);
    expect(row).toMatchObject({
      sessionState: 'qr_required',
      desiredState: 'running',
      kind: 'zalo_personal',
    });
    const stored = await withTenant(a.tenantId, (tx) => findActiveChannelAccount(tx, row.id));
    expect(stored?.createdBy).toBe(a.userId);
    const r = await records(a, row.id);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toMatchObject({
      payload: { channelAccountId: row.id, command: 'start' },
      payload_version: 1,
    });
    expect(r.audits).toHaveLength(1);
    expect(r.audits[0]).toMatchObject({
      action: 'channel.connected',
      actor_kind: 'user',
      actor_id: a.userId,
      object_type: 'channel_account',
      after: { branchId: a.branchId, channelType: 'zalo_personal' },
      event_type: 'audit.channel.connected',
    });
    // All defaults use PostgreSQL now(), constant for the whole transaction.
    expect(Date.parse(r.commands[0]!.created_at)).toBe(Date.parse(row.createdAt));
    expect(Date.parse(r.audits[0]!.created_at)).toBe(Date.parse(row.createdAt));
    expect(Date.parse(r.audits[0]!.event_created_at)).toBe(Date.parse(row.createdAt));
  });
  it('rolls back account and command when the audit writer fails', async () => {
    const a = await fixture();
    const audit = new AuditWriter();
    const record = vi.spyOn(audit, 'record').mockRejectedValue(new AuditError('AUDIT_DB_FAILED'));
    await expect(connect(a, service(1, audit))).rejects.toMatchObject({ code: 'AUDIT_DB_FAILED' });
    const rows = await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`
      SELECT id FROM channel_accounts WHERE tenant_id = ${a.tenantId} AND branch_id = ${a.branchId}
    `),
    );
    expect(rows.rows).toHaveLength(0);
    const attemptedId = record.mock.calls[0]![1].objectId;
    const commands = await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`
      SELECT id FROM outbox_events WHERE tenant_id = ${a.tenantId} AND event_type = 'channel_account.command' AND payload->>'channelAccountId' = ${attemptedId}
    `),
    );
    expect(commands.rows).toHaveLength(0);
  });
  it('enforces the configured branch limit without additional writes', async () => {
    const a = await fixture();
    const row = await connect(a);
    const before = await records(a, row.id);
    await fails(connect(a), 409, 'CHANNEL_ACCOUNT_LIMIT');
    expect(await records(a, row.id)).toEqual(before);
    expect((await service().list(a, {})).items).toHaveLength(1);
    await connect(a, service(2));
    expect((await service().list(a, {})).items).toHaveLength(2);
  });
  it('hides foreign branches and refuses archived branches', async () => {
    const a = await fixture();
    const b = await fixture();
    await fails(service().connect(a, { branchId: b.branchId }), 404, 'NOT_FOUND');
    await withTenant(a.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${a.branchId}`,
      ),
    );
    await fails(connect(a), 409, 'BRANCH_ARCHIVED');
  });
  it('requires confirmation before rescan writes on a connected account', async () => {
    const a = await fixture();
    const row = await connect(a);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${row.id}`),
    );
    const before = await records(a, row.id);
    await fails(service().rescan(a, row.id, {}), 409, 'CHANNEL_RESCAN_CONFIRM_REQUIRED');
    expect(await records(a, row.id)).toEqual(before);
    await service().rescan(a, row.id, { confirm: true });
    const r = await records(a, row.id);
    expect(
      r.commands.filter((c) => (c.payload as { command: string }).command === 'rescan'),
    ).toHaveLength(1);
    expect(r.audits.filter((c) => c.action === 'channel.rescanned')).toEqual([
      expect.objectContaining({ after: { branchId: a.branchId, channelType: 'zalo_personal' } }),
    ]);
  });
  it('rescans disconnected accounts without confirmation and resumes stopped accounts', async () => {
    const a = await fixture();
    const row = await connect(a);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE channel_accounts SET session_state = 'disconnected', desired_state = 'stopped' WHERE id = ${row.id}`,
      ),
    );
    expect(await service().rescan(a, row.id, {})).toMatchObject({ desiredState: 'running' });
  });
  it('removes credentials while preserving conversation history and releasing capacity', async () => {
    const a = await fixture();
    const row = await connect(a);
    await onGatewayConnection(async (query) => {
      await query('BEGIN');
      await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      await query(
        "UPDATE channel_accounts SET session_enc = decode('01', 'hex'), session_key_version = 1 WHERE id = $1",
        [row.id],
      );
      await query('COMMIT');
    });
    // The message fixture reads only the scope fields; its consumer/FakeChannel are unused here.
    const event = message({
      tenantId: a.tenantId,
      channelAccountId: row.id,
      kind: 'zalo_personal',
    } as Parameters<typeof message>[0]);
    await withTenant(a.tenantId, async (tx) => {
      const account = await findActiveChannelAccount(tx, row.id, 'no_key_update');
      if (!account) throw new Error('FIXTURE_ACCOUNT_MISSING');
      const locked = { ...account, statusOrderAt: account.lastStatusAt ?? account.statusChangedAt };
      await messageHandler(tx, locked, event, {
        streamKey: `zalo:events:${row.id}`,
        id: '1-0',
        streamAt: new Date(),
        channelAccountId: row.id,
        tenantId: a.tenantId,
        appendId: uuidv7(),
        kind: 'event',
        eventType: 'message',
        rawAppendId: null,
        payload: event,
      });
    });
    await service().remove(a, row.id);
    await onGatewayConnection(async (query) => {
      await query('BEGIN');
      await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      const rows = await query(
        'SELECT lifecycle, desired_state, session_enc IS NULL AS cleared FROM channel_accounts WHERE id = $1',
        [row.id],
      );
      expect(rows).toEqual([
        expect.objectContaining({ lifecycle: 'removed', desired_state: 'stopped', cleared: true }),
      ]);
      await query('COMMIT');
    });
    const removed = await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`SELECT removed_at FROM channel_accounts WHERE id = ${row.id}`),
    );
    expect(removed.rows[0]?.removed_at).not.toBeNull();
    const history = await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`SELECT id FROM conversations WHERE channel_account_id = ${row.id}`),
    );
    expect(history.rows).toHaveLength(1);
    const r = await records(a, row.id);
    expect(
      r.commands.filter((c) => (c.payload as { command: string }).command === 'stop'),
    ).toHaveLength(1);
    expect(r.audits.filter((c) => c.action === 'channel.removed')).toEqual([
      expect.objectContaining({ before: { branchId: a.branchId, channelType: 'zalo_personal' } }),
    ]);
    await fails(service().remove(a, row.id), 404, 'NOT_FOUND');
    await fails(service().rescan(a, row.id, {}), 404, 'NOT_FOUND');
    await fails(service().qr(a, row.id), 404, 'NOT_FOUND');
    await connect(a);
  });
  it('hides another tenant account for rescan, remove and QR without writes', async () => {
    const a = await fixture();
    const b = await fixture();
    const row = await connect(b);
    const before = await records(b, row.id);
    await fails(service().rescan(a, row.id, {}), 404, 'NOT_FOUND');
    await fails(service().remove(a, row.id), 404, 'NOT_FOUND');
    await fails(service().qr(a, row.id), 404, 'NOT_FOUND');
    expect(await records(b, row.id)).toEqual(before);
    expect(await records(a, row.id)).toEqual({ commands: [], audits: [] });
  });
  it('lists only own active accounts with cursor pages and branch filtering', async () => {
    const a = await fixture();
    const b = await fixture();
    const first = await connect(a, service(3));
    const removed = await connect(a, service(3));
    await service().remove(a, removed.id);
    const branchId = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx
        .insert(branches)
        .values({ id: branchId, tenantId: a.tenantId, name: `Branch ${branchId}` }),
    );
    const second = await service().connect(a, { branchId });
    await connect(b);
    const page = await service().list(a, { limit: '1' });
    expect(page.items.map((r) => r.id)).toEqual([first.id]);
    expect(page.nextCursor).toBe(first.id);
    const next = await service().list(a, { limit: '1', cursor: page.nextCursor! });
    expect(next.items.map((r) => r.id)).toEqual([second.id]);
    expect(next.nextCursor).toBeNull();
    expect((await service().list(a, { branchId })).items.map((r) => r.id)).toEqual([second.id]);
    await fails(service().list(a, { limit: '0' }), 400, 'BAD_REQUEST');
  });
  it('reads a valid expiring QR from Redis', async () => {
    const a = await fixture();
    const row = await connect(a);
    const qr = {
      image: 'iVBORw0KGgo' + 'A'.repeat(64),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    await put(row.id, { tenantId: a.tenantId, ...qr });
    expect((await service().qr(a, row.id)).qr).toEqual(qr);
  });
  it.each(['foreign tenant', 'expired', 'malformed', 'missing'] as const)(
    'returns null QR for %s',
    async (kind) => {
      const a = await fixture();
      const row = await connect(a);
      if (kind !== 'missing')
        await put(
          row.id,
          kind === 'malformed'
            ? '{'
            : {
                tenantId: kind === 'foreign tenant' ? uuidv7() : a.tenantId,
                image: 'iVBORw0KGgo' + 'A'.repeat(64),
                expiresAt: new Date(
                  Date.now() + (kind === 'expired' ? -1000 : 60000),
                ).toISOString(),
              },
        );
      expect(await service().qr(a, row.id)).toMatchObject({
        qr: null,
        sessionState: 'qr_required',
      });
    },
  );
  it('skips the reader for connected accounts even with a valid Redis key', async () => {
    const a = await fixture();
    const row = await connect(a);
    await put(row.id, {
      tenantId: a.tenantId,
      image: 'iVBORw0KGgo' + 'A'.repeat(64),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${row.id}`),
    );
    const qr = new ChannelQrReader(redis);
    const read = vi.spyOn(qr, 'read');
    expect((await service(1, new AuditWriter(), qr).qr(a, row.id)).qr).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
  it('maps a failed Redis read to a stable 503', async () => {
    const a = await fixture();
    const row = await connect(a);
    const qr = new ChannelQrReader({ get: vi.fn().mockRejectedValue(new Error('unavailable')) });
    await fails(service(1, new AuditWriter(), qr).qr(a, row.id), 503, 'SERVICE_UNAVAILABLE');
  });
});
