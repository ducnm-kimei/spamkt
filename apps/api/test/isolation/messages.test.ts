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
  'merged_into_sent_at',
  'provider_ts',
  'recalled_at',
  'send_attempts',
  'send_error',
  'send_sdk_code',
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
    userId,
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
      merged_into_sent_at: sql`${f.sentAt}::timestamptz`,
      provider_ts: sql`${instant}::timestamptz`,
      recalled_at: sql`${instant}::timestamptz`,
      send_attempts: sql`1`,
      send_error: sql`'temporary'`,
      send_sdk_code: sql`216`,
      send_status: sql`'sent'`,
      updated_at: sql`${instant}::timestamptz`,
      zalo_msg_id: sql`'provider'`,
    };
    const expected: Record<(typeof messageUpdates)[number], string | number> = {
      cli_msg_id: 'client',
      merged_into_id: f.staffId,
      merged_into_sent_at: f.sentAt.toISOString(),
      provider_ts: instant,
      recalled_at: instant,
      send_attempts: 1,
      send_error: 'temporary',
      send_sdk_code: 216,
      send_status: 'sent',
      updated_at: instant,
      zalo_msg_id: 'provider',
    };
    const merging = column === 'merged_into_id' || column === 'merged_into_sent_at';
    const id = merging ? f.otherId : f.staffId;
    const companion =
      column === 'merged_into_id'
        ? sql`, merged_into_sent_at=${f.sentAt}::timestamptz`
        : column === 'merged_into_sent_at'
          ? sql`, merged_into_id=${f.staffId}::uuid`
          : sql``;
    const result = await asApp(
      f.tenantId,
      sql`
      UPDATE messages SET ${sql.identifier(column)}=${values[column]}${companion}
      WHERE id=${id} RETURNING ${sql.identifier(column)} AS value
    `,
    );
    expect(result.rows).toHaveLength(1);
    const value = result.rows[0]!.value;
    if (['provider_ts', 'recalled_at', 'updated_at', 'merged_into_sent_at'].includes(column)) {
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

  it('commits a key reserved before its message and suppresses duplicate messages', async () => {
    const f = await fixture();
    const claim = () =>
      withTenant(f.tenantId, async (tx) => {
        const messageId = uuidv7();
        const key = await tx.execute(sql`
        INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
        VALUES(${uuidv7()},${f.tenantId},${f.accountId},'zalo_msg_id','replayed',${messageId},${f.sentAt})
        ON CONFLICT DO NOTHING RETURNING id
      `);
        if (key.rows.length > 0) {
          await tx.execute(sql`
          INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,
            direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
          VALUES(${messageId},${f.tenantId},${f.sentAt},${f.conversationId},${f.accountId},
            'inbound','customer','webchat','text','replayed',${f.sentAt})
        `);
        }
        return key.rows;
      });
    expect(await claim()).toHaveLength(1);
    expect(await claim()).toHaveLength(0);
    expect(
      (await asApp(f.tenantId, sql`SELECT id FROM messages WHERE zalo_msg_id='replayed'`)).rows,
    ).toHaveLength(1);
  });

  it('rejects a reserved target that is still missing at COMMIT', async () => {
    const f = await fixture();
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
      VALUES(${uuidv7()},${f.tenantId},${f.accountId},'zalo_msg_id','dangling',${uuidv7()},${f.sentAt})
    `,
        ),
      ),
    ).toBe('23503');
    expect(
      (await asApp(f.tenantId, sql`SELECT id FROM message_keys WHERE key='dangling'`)).rows,
    ).toHaveLength(0);
  });

  it.each(['zalo_msg_id', 'cli_msg_id'] as const)(
    'refuses changing or clearing a stored %s',
    async (column) => {
      const f = await fixture();
      await asApp(
        f.tenantId,
        sql`UPDATE messages SET ${sql.identifier(column)}='first' WHERE id=${f.staffId}`,
      );
      await asApp(
        f.tenantId,
        sql`UPDATE messages SET ${sql.identifier(column)}='first' WHERE id=${f.staffId}`,
      );
      for (const value of ['second', null]) {
        expect(
          await sqlState(
            asApp(
              f.tenantId,
              sql`
        UPDATE messages SET ${sql.identifier(column)}=${value} WHERE id=${f.staffId}
      `,
            ),
          ),
        ).toBe('23514');
      }
      expect(
        (
          await asApp(
            f.tenantId,
            sql`SELECT ${sql.identifier(column)} AS value FROM messages WHERE id=${f.staffId}`,
          )
        ).rows[0]!.value,
      ).toBe('first');
    },
  );

  it('requires a valid merge target pair and preserves the first merge', async () => {
    const f = await fixture();
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      UPDATE messages SET merged_into_id=${f.staffId} WHERE id=${f.otherId}
    `,
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      UPDATE messages SET merged_into_id=${uuidv7()},merged_into_sent_at=${f.sentAt} WHERE id=${f.otherId}
    `,
        ),
      ),
    ).toBe('23503');
    await asApp(
      f.tenantId,
      sql`
      UPDATE messages SET merged_into_id=${f.staffId},merged_into_sent_at=${f.sentAt} WHERE id=${f.otherId}
    `,
    );
    await asApp(
      f.tenantId,
      sql`
      UPDATE messages SET merged_into_id=${uuidv7()},merged_into_sent_at=now()+interval '1 day' WHERE id=${f.otherId}
    `,
    );
    const rows = await asApp(
      f.tenantId,
      sql`SELECT merged_into_id,merged_into_sent_at FROM messages WHERE id=${f.otherId}`,
    );
    expect(rows.rows[0]!.merged_into_id).toBe(f.staffId);
    expect(Date.parse(String(rows.rows[0]!.merged_into_sent_at))).toBe(f.sentAt.getTime());
  });

  it('rejects keys, recall placeholders and merges outside their account or conversation', async () => {
    const f = await fixture();
    // Add a second account/conversation within this same fresh tenant, so RLS passes.
    const secondAccount = uuidv7();
    const secondConversation = uuidv7();
    const otherAccountConversation = uuidv7();
    const otherConversationMessage = uuidv7();
    const otherAccountMessage = uuidv7();
    const original = await asApp(
      f.tenantId,
      sql`SELECT branch_id FROM conversations WHERE id=${f.conversationId}`,
    );
    const branchId = String(original.rows[0]!.branch_id);
    await withTenant(f.tenantId, async (tx) => {
      expect(
        await createChannelAccount(
          tx,
          {
            id: secondAccount,
            tenantId: f.tenantId,
            branchId,
            kind: 'zalo_personal',
            createdBy: f.userId,
          },
          2,
        ),
      ).toEqual({ ok: true, id: secondAccount });
      await tx.execute(sql`
        INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,status_at,last_message_at)
        VALUES(${secondConversation},${f.tenantId},${f.accountId},${branchId},'group','second',now(),now()),
          (${otherAccountConversation},${f.tenantId},${secondAccount},${branchId},'group','other-account',now(),now())
      `);
    });
    await asApp(
      f.tenantId,
      sql`
      INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,
        direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
      VALUES(${otherConversationMessage},${f.tenantId},${f.sentAt},${secondConversation},${f.accountId},
        'inbound','customer','webchat','text','other-conversation',${f.sentAt}),
        (${otherAccountMessage},${f.tenantId},${f.sentAt},${otherAccountConversation},${secondAccount},
        'inbound','customer','webchat','text','other-account',${f.sentAt})
    `,
    );
    // No target pair: the direct conversation FK must still enforce the placeholder's account.
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
        INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,conversation_id,pending_recall_at)
        VALUES(${uuidv7()},${f.tenantId},${secondAccount},'cli_msg_id','pending-recall',${f.conversationId},now())
      `,
        ),
      ),
    ).toBe('23503');
    // Each transaction reaches COMMIT with an existing target in the wrong scope.
    for (const target of [otherConversationMessage, otherAccountMessage]) {
      expect(
        await sqlState(
          asApp(
            f.tenantId,
            sql`
          UPDATE messages SET merged_into_id=${target},merged_into_sent_at=${f.sentAt}
          WHERE id=${f.otherId}
        `,
          ),
        ),
      ).toBe('23503');
    }
    expect(
      (await asApp(f.tenantId, sql`SELECT merged_into_id FROM messages WHERE id=${f.otherId}`))
        .rows[0]!.merged_into_id,
    ).toBeNull();
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
      VALUES(${uuidv7()},${f.tenantId},${f.sentAt},${f.conversationId},${secondAccount},'inbound','customer','webchat','text','mismatch',${f.sentAt})
    `,
        ),
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
      VALUES(${uuidv7()},${f.tenantId},${secondAccount},'zalo_msg_id','mismatch',${f.inboundId},${f.sentAt})
    `,
        ),
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        asApp(
          f.tenantId,
          sql`
      INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,conversation_id,message_id,message_sent_at)
      VALUES(${uuidv7()},${f.tenantId},${f.accountId},'cli_msg_id','mismatch',${secondConversation},${f.inboundId},${f.sentAt})
    `,
        ),
      ),
    ).toBe('23503');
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
