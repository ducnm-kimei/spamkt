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
      channel: {
        accountsPerBranch: limit,
        ingest: { maxAttempts: 5, concurrency: 4 },
        profileInlineWaitMs: 1500,
      },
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
/** The owner's channel.connect access (`all`). */
const all = (a: Fixture) => ({
  userId: a.userId,
  scope: { all: true, branchIds: [], assigned: false, own: false },
});
/** S15-03b: a synthetic branch-scoped channel.connect access (Manager gets it in S15-03c). */
const onBranch = (a: Fixture, branchId: string) => ({
  userId: a.userId,
  scope: { all: false, branchIds: [branchId], assigned: false, own: false },
});
async function addBranchTo(a: Fixture): Promise<string> {
  const id = uuidv7();
  await withTenant(a.tenantId, (tx) =>
    tx.insert(branches).values({ id, tenantId: a.tenantId, name: `Branch ${id}` }),
  );
  return id;
}
async function link(a: Fixture, accountId: string, branchId: string) {
  await withTenant(a.tenantId, (tx) =>
    tx.execute(sql`
      INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${a.tenantId}, ${accountId}, ${branchId})
    `),
  );
}
async function linkRows(a: Fixture) {
  const rows = await withTenant(a.tenantId, (tx) =>
    tx.execute<{ channel_account_id: string; branch_id: string; is_default: boolean }>(sql`
      SELECT channel_account_id, branch_id, is_default FROM channel_account_branches
      ORDER BY channel_account_id, branch_id
    `),
  );
  return rows.rows;
}
const connect = (a: Fixture, s = service()) => s.connect(a, all(a), { branchId: a.branchId });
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
    expect((await service().list(a, all(a), {})).items).toHaveLength(1);
    await connect(a, service(2));
    expect((await service().list(a, all(a), {})).items).toHaveLength(2);
  });
  it('hides foreign branches and refuses archived branches', async () => {
    const a = await fixture();
    const b = await fixture();
    await fails(service().connect(a, all(a), { branchId: b.branchId }), 404, 'NOT_FOUND');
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
    await fails(service().rescan(a, all(a), row.id, {}), 409, 'CHANNEL_RESCAN_CONFIRM_REQUIRED');
    expect(await records(a, row.id)).toEqual(before);
    await service().rescan(a, all(a), row.id, { confirm: true });
    const r = await records(a, row.id);
    expect(
      r.commands.filter((c) => (c.payload as { command: string }).command === 'rescan'),
    ).toHaveLength(1);
    expect(r.audits.filter((c) => c.action === 'channel.rescanned')).toEqual([
      expect.objectContaining({ after: { branchId: a.branchId, channelType: 'zalo_personal' } }),
    ]);
  });
  it('requests a phone sync only for a connected account, with one command and one audit', async () => {
    const a = await fixture();
    const row = await connect(a);
    const before = await records(a, row.id);
    await fails(service().syncMessages(a, all(a), row.id), 409, 'CHANNEL_SYNC_NOT_CONNECTED');
    expect(await records(a, row.id)).toEqual(before);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${row.id}`),
    );
    await service().syncMessages(a, all(a), row.id);
    const r = await records(a, row.id);
    expect(
      r.commands.filter((c) => (c.payload as { command: string }).command === 'sync_messages'),
    ).toHaveLength(1);
    expect(r.audits.filter((c) => c.action === 'channel.sync_requested')).toEqual([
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
    expect(await service().rescan(a, all(a), row.id, {})).toMatchObject({
      desiredState: 'running',
    });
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
      await messageHandler(
        tx,
        locked,
        event,
        {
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
        },
        null,
      );
    });
    await service().remove(a, all(a), row.id);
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
    await fails(service().remove(a, all(a), row.id), 404, 'NOT_FOUND');
    await fails(service().rescan(a, all(a), row.id, {}), 404, 'NOT_FOUND');
    await fails(service().qr(a, all(a), row.id), 404, 'NOT_FOUND');
    await connect(a);
  });
  it('hides another tenant account for rescan, remove and QR without writes', async () => {
    const a = await fixture();
    const b = await fixture();
    const row = await connect(b);
    const before = await records(b, row.id);
    await fails(service().rescan(a, all(a), row.id, {}), 404, 'NOT_FOUND');
    await fails(service().syncMessages(a, all(a), row.id), 404, 'NOT_FOUND');
    await fails(service().remove(a, all(a), row.id), 404, 'NOT_FOUND');
    await fails(service().qr(a, all(a), row.id), 404, 'NOT_FOUND');
    expect(await records(b, row.id)).toEqual(before);
    expect(await records(a, row.id)).toEqual({ commands: [], audits: [] });
  });
  it('lists only own active accounts with cursor pages and branch filtering', async () => {
    const a = await fixture();
    const b = await fixture();
    const first = await connect(a, service(3));
    const removed = await connect(a, service(3));
    await service().remove(a, all(a), removed.id);
    const branchId = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx
        .insert(branches)
        .values({ id: branchId, tenantId: a.tenantId, name: `Branch ${branchId}` }),
    );
    const second = await service().connect(a, all(a), { branchId });
    await connect(b);
    const page = await service().list(a, all(a), { limit: '1' });
    expect(page.items.map((r) => r.id)).toEqual([first.id]);
    expect(page.nextCursor).toBe(first.id);
    const next = await service().list(a, all(a), { limit: '1', cursor: page.nextCursor! });
    expect(next.items.map((r) => r.id)).toEqual([second.id]);
    expect(next.nextCursor).toBeNull();
    expect((await service().list(a, all(a), { branchId })).items.map((r) => r.id)).toEqual([
      second.id,
    ]);
    await fails(service().list(a, all(a), { limit: '0' }), 400, 'BAD_REQUEST');
  });
  it('reads a valid expiring QR from Redis', async () => {
    const a = await fixture();
    const row = await connect(a);
    const qr = {
      image: 'iVBORw0KGgo' + 'A'.repeat(64),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    await put(row.id, { tenantId: a.tenantId, ...qr });
    expect((await service().qr(a, all(a), row.id)).qr).toEqual(qr);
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
      expect(await service().qr(a, all(a), row.id)).toMatchObject({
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
    expect((await service(1, new AuditWriter(), qr).qr(a, all(a), row.id)).qr).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
  it('maps a failed Redis read to a stable 503', async () => {
    const a = await fixture();
    const row = await connect(a);
    const qr = new ChannelQrReader({ get: vi.fn().mockRejectedValue(new Error('unavailable')) });
    await fails(
      service(1, new AuditWriter(), qr).qr(a, all(a), row.id),
      503,
      'SERVICE_UNAVAILABLE',
    );
  });

  describe('S15-03b: channel.connect scoped by the account branch list (synthetic branch access)', () => {
    it('connects only on a branch in scope (outside: 404, no account)', async () => {
      const a = await fixture();
      const b2 = await addBranchTo(a);
      const access = onBranch(a, a.branchId);
      expect(await service(2).connect(a, access, { branchId: a.branchId })).toMatchObject({
        branchId: a.branchId,
      });
      await fails(service(2).connect(a, access, { branchId: b2 }), 404, 'NOT_FOUND');
      const rows = await withTenant(a.tenantId, (tx) =>
        tx.execute(sql`SELECT id FROM channel_accounts WHERE branch_id = ${b2}`),
      );
      expect(rows.rows).toHaveLength(0);
    });
    it('rescans and reads the QR of an account linked to a branch in scope only', async () => {
      const a = await fixture();
      const b2 = await addBranchTo(a);
      const onB1 = await connect(a);
      const onB2 = await service().connect(a, all(a), { branchId: b2 });
      const access = onBranch(a, a.branchId);
      expect(await service().rescan(a, access, onB1.id, {})).toMatchObject({ id: onB1.id });
      expect(await service().qr(a, access, onB1.id)).toMatchObject({ id: onB1.id });
      const before = await records(a, onB2.id);
      await fails(service().rescan(a, access, onB2.id, {}), 404, 'NOT_FOUND');
      await fails(service().qr(a, access, onB2.id), 404, 'NOT_FOUND');
      expect(await records(a, onB2.id)).toEqual(before);
      // Linked to B1 as well: now in scope.
      await link(a, onB2.id, a.branchId);
      expect(await service().qr(a, access, onB2.id)).toMatchObject({ id: onB2.id });
    });
    it('requests a phone sync only for an account linked to a branch in scope', async () => {
      const a = await fixture();
      const b2 = await addBranchTo(a);
      const onB1 = await connect(a);
      const onB2 = await service().connect(a, all(a), { branchId: b2 });
      await withTenant(a.tenantId, (tx) =>
        tx.execute(
          sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id IN (${onB1.id}, ${onB2.id})`,
        ),
      );
      const access = onBranch(a, a.branchId);
      expect(await service().syncMessages(a, access, onB1.id)).toMatchObject({ id: onB1.id });
      const before = await records(a, onB2.id);
      await fails(service().syncMessages(a, access, onB2.id), 404, 'NOT_FOUND');
      expect(await records(a, onB2.id)).toEqual(before);
    });
    it('removes an account of one branch in scope; shared 403; outside 404', async () => {
      const a = await fixture();
      const b2 = await addBranchTo(a);
      const b3 = await addBranchTo(a);
      const only = await connect(a, service(3));
      const shared = await connect(a, service(3));
      await link(a, shared.id, b2);
      const elsewhere = await service().connect(a, all(a), { branchId: b3 });
      const access = onBranch(a, a.branchId);
      await service().remove(a, access, only.id);
      expect((await records(a, only.id)).audits.map((r) => r.action)).toContain('channel.removed');
      const before = await records(a, shared.id);
      await fails(service().remove(a, access, shared.id), 403, 'PERMISSION_DENIED');
      expect(await records(a, shared.id)).toEqual(before);
      await fails(service().remove(a, access, elsewhere.id), 404, 'NOT_FOUND');
      // The owner (`all`) removes a shared account.
      await service().remove(a, all(a), shared.id);
    });
    it('updateBranchLinks: a failing audit writer rolls the link rows back', async () => {
      const a = await fixture();
      const b2 = await addBranchTo(a);
      const x = await connect(a);
      const before = await linkRows(a);
      const audit = new AuditWriter();
      vi.spyOn(audit, 'record').mockRejectedValue(new AuditError('AUDIT_DB_FAILED'));
      await expect(
        service(1, audit).updateBranchLinks(a, all(a), b2, {
          channelAccountIds: [x.id],
          defaultChannelAccountId: x.id,
        }),
      ).rejects.toMatchObject({ code: 'AUDIT_DB_FAILED' });
      expect(await linkRows(a)).toEqual(before);
    });
    it('updateBranchLinks refuses a branch-scoped caller before any read (403)', async () => {
      const a = await fixture();
      const x = await connect(a);
      await fails(
        service().updateBranchLinks(a, onBranch(a, a.branchId), a.branchId, {
          channelAccountIds: [x.id],
          defaultChannelAccountId: null,
        }),
        403,
        'PERMISSION_DENIED',
      );
    });
  });
});
