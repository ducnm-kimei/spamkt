// S2-05b, migration 0035: spa_app column grants, durable dedupe and tenant isolation.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users, customers, conversations, messages } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const messageUpdates = [
  'cli_msg_id',
  'merged_into_id',
  'provider_ts',
  'recalled_at',
  'send_attempts',
  'send_error',
  'send_status',
  'updated_at',
  'zalo_msg_id',
] as const;
const keyUpdates = ['message_id', 'message_sent_at', 'pending_recall_at', 'updated_at'] as const;

async function fixture() {
  const tenantId = await createTestTenant('Messages schema');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const inboundId = uuidv7();
  const staffId = uuidv7();
  const otherId = uuidv7();
  const keyId = uuidv7();
  const sentAt = new Date();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Messages branch' });
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Staff',
      email: 'messages@spa.vn',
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
    await tx.insert(messages).values([
      { ...common, id: inboundId, direction: 'inbound', origin: 'customer', zaloMsgId: 'inbound' },
      {
        ...common,
        id: staffId,
        direction: 'outbound',
        origin: 'staff',
        externalMessageId: uuidv7(),
        sentByUserId: userId,
        sendStatus: 'queued',
      },
      { ...common, id: otherId, direction: 'outbound', origin: 'other_device', zaloMsgId: 'echo' },
    ]);
    await tx.execute(sql`
      INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
      VALUES(${keyId},${tenantId},${accountId},'zalo_msg_id','inbound',${inboundId},${sentAt})
    `);
  });
  return {
    tenantId,
    accountId,
    conversationId,
    inboundId,
    staffId,
    otherId,
    keyId,
    sentAt,
  };
}

afterAll(closeDatabase);

describe('messages and message_keys as spa_app', () => {
  it.each(messageUpdates)('updates messages.%s', async (column) => {
    const f = await fixture();
    const instant = new Date(Date.now() + 1000).toISOString();
    const values: Record<(typeof messageUpdates)[number], SQL> = {
      cli_msg_id: sql`'client'`,
      merged_into_id: sql`${f.staffId}::uuid`,
      provider_ts: sql`${instant}::timestamptz`,
      recalled_at: sql`${instant}::timestamptz`,
      send_attempts: sql`1`,
      send_error: sql`'temporary'`,
      send_status: sql`'sent'`,
      updated_at: sql`${instant}::timestamptz`,
      zalo_msg_id: sql`'provider'`,
    };
    const expected: Record<(typeof messageUpdates)[number], string | number> = {
      cli_msg_id: 'client',
      merged_into_id: f.staffId,
      provider_ts: instant,
      recalled_at: instant,
      send_attempts: 1,
      send_error: 'temporary',
      send_status: 'sent',
      updated_at: instant,
      zalo_msg_id: 'provider',
    };
    const id = column === 'merged_into_id' ? f.otherId : f.staffId;
    const result = await asApp(
      f.tenantId,
      sql`
      UPDATE messages SET ${sql.identifier(column)}=${values[column]}
      WHERE id=${id} RETURNING ${sql.identifier(column)} AS value
    `,
    );
    expect(result.rows).toHaveLength(1);
    const value = result.rows[0]!.value;
    if (['provider_ts', 'recalled_at', 'updated_at'].includes(column)) {
      expect(Date.parse(String(value))).toBe(Date.parse(String(expected[column])));
    } else {
      expect(value).toBe(expected[column]);
    }
  });

  it.each([
    'text',
    'origin',
    'direction',
    'sent_at',
    'conversation_id',
    'channel_account_id',
    'external_message_id',
    'sent_by_user_id',
    'created_at',
    'received_at',
    'msg_type',
  ] as const)('refuses messages.%s and preserves the row', async (column) => {
    const f = await fixture();
    const before = await asApp(f.tenantId, sql`SELECT * FROM messages WHERE id=${f.staffId}`);
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
        UPDATE messages SET ${sql.identifier(column)}=${sql.identifier(column)}
        WHERE id=${f.staffId}
      `,
        ),
      ),
    ).toBe('42501');
    const after = await asApp(f.tenantId, sql`SELECT * FROM messages WHERE id=${f.staffId}`);
    expect(after.rows).toEqual(before.rows);
  });

  it.each(['DELETE FROM messages', 'TRUNCATE messages', 'DELETE FROM message_keys'] as const)(
    'refuses %s',
    async (statement) => {
      const f = await fixture();
      expect(await sqlState(asApp(f.tenantId, sql.raw(statement)))).toBe('42501');
    },
  );

  it.each(keyUpdates)('updates message_keys.%s', async (column) => {
    const f = await fixture();
    const instant = new Date(Date.now() + 1000).toISOString();
    // Both messages share sent_at, so a repoint can change message_id alone.
    const values: Record<(typeof keyUpdates)[number], SQL> = {
      message_id: sql`${f.staffId}::uuid`,
      message_sent_at: sql`${f.sentAt}::timestamptz`,
      pending_recall_at: sql`${instant}::timestamptz`,
      updated_at: sql`${instant}::timestamptz`,
    };
    const result = await asApp(
      f.tenantId,
      sql`
      UPDATE message_keys SET ${sql.identifier(column)}=${values[column]}
      WHERE id=${f.keyId} RETURNING ${sql.identifier(column)} AS value
    `,
    );
    expect(result.rows).toHaveLength(1);
    if (column === 'message_id') {
      expect(result.rows[0]!.value).toBe(f.staffId);
    } else {
      expect(Date.parse(String(result.rows[0]!.value))).toBe(
        column === 'message_sent_at' ? f.sentAt.getTime() : Date.parse(instant),
      );
    }
  });

  it.each(['key', 'kind', 'conversation_id', 'channel_account_id'] as const)(
    'refuses message_keys.%s',
    async (column) => {
      const f = await fixture();
      const before = await asApp(f.tenantId, sql`SELECT * FROM message_keys WHERE id=${f.keyId}`);
      expect(
        await sqlState(
          asApp(
            f.tenantId,
            sql`
          UPDATE message_keys SET ${sql.identifier(column)}=${sql.identifier(column)}
          WHERE id=${f.keyId}
        `,
          ),
        ),
      ).toBe('42501');
      expect(
        (await asApp(f.tenantId, sql`SELECT * FROM message_keys WHERE id=${f.keyId}`)).rows,
      ).toEqual(before.rows);
    },
  );

  it('dedupes NULL conversation recall keys with ON CONFLICT RETURNING', async () => {
    const f = await fixture();
    const claim = () =>
      asApp(
        f.tenantId,
        sql`
      INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at)
      VALUES(${uuidv7()},${f.tenantId},${f.accountId},'zalo_msg_id','replayed',now())
      ON CONFLICT DO NOTHING RETURNING id
    `,
      );
    expect((await claim()).rows).toHaveLength(1);
    expect((await claim()).rows).toHaveLength(0);
  });

  it('refuses direct partition SELECT', async () => {
    const f = await fixture();
    const partition = `messages_y${f.sentAt.getUTCFullYear()}m${String(
      f.sentAt.getUTCMonth() + 1,
    ).padStart(2, '0')}`;
    expect(await sqlState(asApp(f.tenantId, sql`SELECT * FROM ${sql.identifier(partition)}`))).toBe(
      '42501',
    );
  });

  it('hides A from B and refuses B referencing A conversation', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(
      (await asApp(b.tenantId, sql`SELECT id FROM messages WHERE tenant_id=${a.tenantId}`)).rows,
    ).toHaveLength(0);
    expect(
      (await asApp(b.tenantId, sql`SELECT id FROM message_keys WHERE tenant_id=${a.tenantId}`))
        .rows,
    ).toHaveLength(0);
    // B passes RLS; composite FK (B, A's conversation) is absent, so PostgreSQL returns 23503.
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`
        INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,
          direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
        VALUES(${uuidv7()},${b.tenantId},${b.sentAt},${a.conversationId},${b.accountId},
          'inbound','customer','webchat','text','cross',${b.sentAt})
      `,
        ),
      ),
    ).toBe('23503');
  });

  it.each(['messages', 'message_keys'] as const)('refuses platform SELECT on %s', async (table) => {
    const f = await fixture();
    expect(
      await sqlState(
        withPlatformTenant(f.tenantId, (tx) =>
          tx.execute(sql`SELECT * FROM ${sql.identifier(table)}`),
        ),
      ),
    ).toBe('42501');
  });
});
