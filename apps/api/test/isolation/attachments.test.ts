// S2-05c, migration 0036: spa_app processing grants, transitions and isolation.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  attachments,
  branches,
  users,
  customers,
  conversations,
  messages,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const attachmentUpdates = [
  'attempts',
  'duration_ms',
  'error_code',
  'height',
  'mime_type',
  'size_bytes',
  'source_url',
  'status',
  'storage_key',
  'stored_at',
  'thumbnail_key',
  'updated_at',
  'width',
] as const;

async function fixture() {
  const tenantId = await createTestTenant('Attachments schema');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const inboundId = uuidv7();
  const attachmentId = uuidv7();
  const sentAt = new Date();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Attachments branch' });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Staff',
      email: 'attachments@spa.vn',
    });
    expect(
      await createChannelAccount(
        tx,
        { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        1,
      ),
    ).toEqual({ ok: true, id: accountId });
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      primaryBranchId: branchId,
      source: 'zalo',
    });
    await tx.insert(conversations).values({
      id: conversationId,
      tenantId,
      channelAccountId: accountId,
      branchId,
      threadType: 'user',
      threadId: 'thread',
      customerId,
      statusAt: sentAt,
      lastMessageAt: sentAt,
    });
    const common = {
      tenantId,
      sentAt,
      conversationId,
      channelAccountId: accountId,
      msgType: 'webchat',
      contentKind: 'text' as const,
      receivedAt: sentAt,
      text: 'original',
    };
    await tx.insert(messages).values({
      ...common,
      id: inboundId,
      direction: 'inbound',
      origin: 'customer',
      zaloMsgId: 'inbound',
    });
    await tx.insert(attachments).values({
      id: attachmentId,
      tenantId,
      messageId: inboundId,
      messageSentAt: sentAt,
      kind: 'photo',
      sourceUrl: 'https://cdn.example/media',
    });
  });
  return { tenantId, inboundId, sentAt, attachmentId };
}

// pg returns timestamptz strings; compare unchanged rows using instants.
function rowInstants(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      ['message_sent_at', 'stored_at', 'created_at', 'updated_at'].includes(column) &&
      value !== null
        ? Date.parse(String(value))
        : value,
    ]),
  );
}

afterAll(closeDatabase);

describe('attachments as spa_app', () => {
  it('inserts a pending attachment', async () => {
    const f = await fixture();
    const result = await asApp(
      f.tenantId,
      sql`SELECT status, attempts, position FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(result.rows).toEqual([{ status: 'pending', attempts: 0, position: 0 }]);
  });

  it.each(attachmentUpdates)('updates attachments.%s', async (column) => {
    const f = await fixture();
    const instant = new Date(Date.now() + 1000).toISOString();
    const key = `tenants/${f.tenantId}/media/test`;
    const values: Record<(typeof attachmentUpdates)[number], SQL> = {
      attempts: sql`1`,
      duration_ms: sql`100`,
      error_code: sql`'expired'`,
      height: sql`20`,
      mime_type: sql`'image/png'`,
      size_bytes: sql`52428800`,
      source_url: sql`'https://cdn.example/updated'`,
      status: sql`'failed'`,
      storage_key: sql`${key}`,
      stored_at: sql`${instant}::timestamptz`,
      thumbnail_key: sql`${key + '/thumb'}`,
      updated_at: sql`${instant}::timestamptz`,
      width: sql`10`,
    };
    const expected: Record<(typeof attachmentUpdates)[number], string | number> = {
      attempts: 1,
      duration_ms: 100,
      error_code: 'expired',
      height: 20,
      mime_type: 'image/png',
      size_bytes: 52428800,
      source_url: 'https://cdn.example/updated',
      status: 'failed',
      storage_key: key,
      stored_at: instant,
      thumbnail_key: `${key}/thumb`,
      updated_at: instant,
      width: 10,
    };
    // Coupled CHECKs require a complete stored state when testing either storage field.
    const stored = ['storage_key', 'stored_at', 'thumbnail_key'].includes(column);
    const companion = stored
      ? sql`, status='stored', source_url=NULL${column === 'storage_key' ? sql`` : sql`, storage_key=${key}`}${column === 'stored_at' ? sql`` : sql`, stored_at=${instant}::timestamptz`}`
      : column === 'status'
        ? sql`, error_code='expired'`
        : sql``;
    const result = await asApp(
      f.tenantId,
      sql`UPDATE attachments SET ${sql.identifier(column)}=${values[column]}${companion} WHERE id=${f.attachmentId} RETURNING ${sql.identifier(column)} AS value`,
    );
    expect(result.rows).toHaveLength(1);
    const value = result.rows[0]!.value;
    if (column === 'stored_at' || column === 'updated_at') {
      expect(Date.parse(String(value))).toBe(Date.parse(String(expected[column])));
    } else if (column === 'size_bytes') {
      expect(Number(value)).toBe(expected[column]);
    } else {
      expect(value).toBe(expected[column]);
    }
  });

  it('transitions pending to stored and clears the source URL', async () => {
    const f = await fixture();
    const instant = new Date().toISOString();
    const key = `tenants/${f.tenantId}/media/test`;
    const result = await asApp(
      f.tenantId,
      sql`UPDATE attachments SET status='stored', storage_key=${key}, stored_at=${instant}::timestamptz, source_url=NULL WHERE id=${f.attachmentId} RETURNING status,storage_key,stored_at,source_url`,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ status: 'stored', storage_key: key, source_url: null });
    expect(Date.parse(String(result.rows[0]!.stored_at))).toBe(Date.parse(instant));
  });

  it.each([
    'message_id',
    'message_sent_at',
    'position',
    'kind',
    'file_name',
    'tenant_id',
    'created_at',
  ] as const)('refuses attachments.%s and preserves the row', async (column) => {
    const f = await fixture();
    const before = await asApp(
      f.tenantId,
      sql`SELECT * FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`UPDATE attachments SET ${sql.identifier(column)}=${sql.identifier(column)} WHERE id=${f.attachmentId}`,
        ),
      ),
    ).toBe('42501');
    const after = await asApp(
      f.tenantId,
      sql`SELECT * FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(after.rows.map(rowInstants)).toEqual(before.rows.map(rowInstants));
  });

  it.each(['DELETE FROM attachments', 'TRUNCATE attachments'] as const)(
    'refuses %s',
    async (statement) => {
      const f = await fixture();
      expect(await sqlState(asApp(f.tenantId, sql.raw(statement)))).toBe('42501');
    },
  );

  it('hides A from B', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(
      (await asApp(b.tenantId, sql`SELECT id FROM attachments WHERE tenant_id=${a.tenantId}`)).rows,
    ).toHaveLength(0);
  });

  it.each(['storage_key', 'stored_at', 'pending', 'failed'] as const)(
    'refuses changing stored media: %s',
    async (change) => {
      const f = await fixture();
      const key = `tenants/${f.tenantId}/media/final`;
      const instant = f.sentAt.toISOString();
      await asApp(
        f.tenantId,
        sql`UPDATE attachments SET status='stored',storage_key=${key},stored_at=${instant}::timestamptz,source_url=NULL WHERE id=${f.attachmentId}`,
      );
      // Idempotent processing is allowed, without changing any final value.
      await asApp(
        f.tenantId,
        sql`UPDATE attachments SET status=status,storage_key=storage_key,stored_at=stored_at WHERE id=${f.attachmentId}`,
      );
      const before = await asApp(
        f.tenantId,
        sql`SELECT * FROM attachments WHERE id=${f.attachmentId}`,
      );
      const changes: Record<typeof change, SQL> = {
        storage_key: sql`storage_key=${key + '/replacement'}`,
        stored_at: sql`stored_at=${new Date(f.sentAt.getTime() + 1000).toISOString()}::timestamptz`,
        pending: sql`status='pending',storage_key=NULL,stored_at=NULL`,
        failed: sql`status='failed',error_code='expired',storage_key=NULL,stored_at=NULL`,
      };
      expect(
        await sqlState(
          asApp(
            f.tenantId,
            sql`UPDATE attachments SET ${changes[change]} WHERE id=${f.attachmentId}`,
          ),
        ),
      ).toBe('23514');
      const after = await asApp(
        f.tenantId,
        sql`SELECT * FROM attachments WHERE id=${f.attachmentId}`,
      );
      expect(after.rows.map(rowInstants)).toEqual(before.rows.map(rowInstants));
    },
  );

  it.each(['replace', 'clear'] as const)('refuses %s of a stored thumbnail', async (change) => {
    const f = await fixture();
    const key = `tenants/${f.tenantId}/media/final`;
    const thumbnail = key + '/thumb';
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET status='stored',storage_key=${key},stored_at=${f.sentAt.toISOString()}::timestamptz,source_url=NULL WHERE id=${f.attachmentId}`,
    );
    // The thumbnail may arrive later, but can only be set once.
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET thumbnail_key=${thumbnail} WHERE id=${f.attachmentId}`,
    );
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET thumbnail_key=${thumbnail} WHERE id=${f.attachmentId}`,
    );
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`UPDATE attachments SET thumbnail_key=${change === 'clear' ? null : key + '/other-thumb'} WHERE id=${f.attachmentId}`,
        ),
      ),
    ).toBe('23514');
    const after = await asApp(
      f.tenantId,
      sql`SELECT thumbnail_key FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(after.rows).toEqual([{ thumbnail_key: thumbnail }]);
  });

  it.each([0, 1])('refuses failed retry without increasing attempts (%s)', async (attempts) => {
    const f = await fixture();
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET status='failed',error_code='expired',attempts=1 WHERE id=${f.attachmentId}`,
    );
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`UPDATE attachments SET status='pending',attempts=${attempts} WHERE id=${f.attachmentId}`,
        ),
      ),
    ).toBe('23514');
    const after = await asApp(
      f.tenantId,
      sql`SELECT status,attempts FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(after.rows).toEqual([{ status: 'failed', attempts: 1 }]);
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET status='pending',attempts=2 WHERE id=${f.attachmentId}`,
    );
    const retried = await asApp(
      f.tenantId,
      sql`SELECT status,attempts FROM attachments WHERE id=${f.attachmentId}`,
    );
    expect(retried.rows).toEqual([{ status: 'pending', attempts: 2 }]);
  });

  it('accepts uppercase HTTPS and refuses HTTP', async () => {
    const f = await fixture();
    await asApp(
      f.tenantId,
      sql`UPDATE attachments SET source_url='HTTPS://cdn.example/media' WHERE id=${f.attachmentId}`,
    );
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`UPDATE attachments SET source_url='http://cdn.example/media' WHERE id=${f.attachmentId}`,
        ),
      ),
    ).toBe('23514');
  });

  it('refuses INSERT with a tenant different from the current context', async () => {
    const a = await fixture();
    const b = await fixture();
    // All referenced fields belong to B, so WITH CHECK is the only failing condition.
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(${uuidv7()},${b.tenantId},${b.inboundId},${b.sentAt.toISOString()}::timestamptz,1,'photo')`,
        ),
      ),
    ).toBe('42501');
  });

  it('refuses A referencing a message from B', async () => {
    const a = await fixture();
    const b = await fixture();
    // A passes WITH CHECK; the tenant-leading message FK must refuse B's target.
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(${uuidv7()},${a.tenantId},${b.inboundId},${b.sentAt.toISOString()}::timestamptz,1,'photo')`,
        ),
      ),
    ).toBe('23503');
  });

  it('refuses platform SELECT with valid tenant context', async () => {
    const f = await fixture();
    expect(
      await sqlState(
        withPlatformTenant(f.tenantId, (tx) => tx.execute(sql`SELECT * FROM attachments`)),
      ),
    ).toBe('42501');
  });
});
