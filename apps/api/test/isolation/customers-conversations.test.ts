// S2-04, migration 0033: spa_app grants, tenant isolation, Q-07 and monotone read upserts.
// Exact owner-side catalog/constraints: db/customers-conversations.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  users,
  customers,
  customerIdentities,
  customerAssignees,
  conversations,
  conversationReads,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { errorSqlState, failureOf, sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const tables = [
  'customers',
  'customer_identities',
  'customer_assignees',
  'conversations',
  'conversation_reads',
] as const;
const grantedUpdates = [
  ['customers', 'full_name'],
  ['customers', 'birth_date'],
  ['customers', 'gender'],
  ['customers', 'address'],
  ['customers', 'tier'],
  ['customers', 'stage'],
  ['customers', 'custom_fields'],
  ['customers', 'version'],
  ['customer_identities', 'display_name'],
  ['customer_identities', 'updated_at'],
  ['customer_identities', 'customer_id'],
  ['conversations', 'customer_id'],
  ['customers', 'display_name'],
  ['customers', 'updated_at'],
  // S15-22b, migration 0101: UPDATE on source is granted; the source_guard trigger limits the values.
  ['customers', 'source'],
  ['conversations', 'awaiting_reply_since'],
  ['conversations', 'last_inbound_at'],
  ['conversations', 'last_message_at'],
  ['conversations', 'last_message_direction'],
  ['conversations', 'last_message_id'],
  ['conversations', 'last_message_preview'],
  ['conversations', 'sla_notified_since'],
  ['conversations', 'status'],
  ['conversations', 'status_at'],
  ['conversations', 'title'],
  ['conversations', 'updated_at'],
  ['conversation_reads', 'last_read_at'],
  ['conversation_reads', 'updated_at'],
] as const;

async function fixture() {
  const tenantId = await createTestTenant('Customer conversation schema');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const account2Id = uuidv7();
  const customerId = uuidv7();
  const identityId = uuidv7();
  const conversationId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Owner', email: 'owner@spa.vn' });
    for (const id of [accountId, account2Id]) {
      const result = await createChannelAccount(
        tx,
        { id, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        2,
      );
      expect(result).toEqual({ ok: true, id });
    }
    // Broad Drizzle INSERTs are intentionally supported on these four tables.
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      source: 'zalo',
    });
    await tx.insert(customerIdentities).values({
      id: identityId,
      tenantId,
      customerId,
      kind: 'zalo_uid',
      channelAccountId: accountId,
      value: 'same',
    });
    await tx.insert(conversations).values({
      id: conversationId,
      tenantId,
      channelAccountId: accountId,
      branchId,
      threadType: 'user',
      threadId: 'same',
      customerId,
      statusAt: new Date(),
      lastMessageAt: new Date(),
    });
    await tx.insert(conversationReads).values({
      tenantId,
      conversationId,
      userId,
      lastReadAt: new Date('2026-11-02T00:00:00Z'),
    });
  });
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind,assigned_by) VALUES ($1,$2,$3,'sale',$3)",
      [tenantId, customerId, userId],
    ),
  );
  return {
    tenantId,
    branchId,
    userId,
    accountId,
    account2Id,
    customerId,
    identityId,
    conversationId,
  };
}

afterAll(closeDatabase);

describe('customers and conversations as spa_app', () => {
  it('Drizzle INSERTs and SELECTs all five tables, customer_assignees included', async () => {
    const a = await fixture();
    const rows = await withTenant(a.tenantId, async (tx) => [
      await tx.select().from(customers),
      await tx.select().from(customerIdentities),
      await tx.select().from(customerAssignees),
      await tx.select().from(conversations),
      await tx.select().from(conversationReads),
    ]);
    for (const tableRows of rows) expect(tableRows).toHaveLength(1);
    await withTenant(a.tenantId, async (tx) => {
      const userId = uuidv7();
      await tx.insert(users).values({
        id: userId,
        tenantId: a.tenantId,
        fullName: 'Second',
        email: 'second@spa.vn',
      });
      await tx.insert(customerAssignees).values({
        tenantId: a.tenantId,
        customerId: a.customerId,
        userId,
        kind: 'sale',
      });
      expect(await tx.select().from(customerAssignees)).toHaveLength(2);
    });
  });

  it.each(grantedUpdates)('can UPDATE %s.%s', async (table, column) => {
    const a = await fixture();
    const result = await asApp(
      a.tenantId,
      sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)} WHERE tenant_id = ${a.tenantId}`,
    );
    expect(result.rowCount).toBe(1);
  });

  it.each([
    ['customer_identities', 'value'],
    ['conversations', 'branch_id'],
    ['conversations', 'channel_account_id'],
    ['conversations', 'thread_id'],
    ['conversation_reads', 'user_id'],
    ['customer_assignees', 'kind'],
    ['customer_assignees', 'user_id'],
    ['customer_assignees', 'customer_id'],
    ['customer_assignees', 'assigned_by'],
    ['customer_identities', 'kind'],
    ['customer_identities', 'value_bidx'],
    ['customer_identities', 'channel_account_id'],
    ['customers', 'tenant_id'],
  ])('cannot UPDATE %s.%s', async (table, column) => {
    const a = await fixture();
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)} WHERE tenant_id = ${a.tenantId}`,
        ),
      ),
    ).toBe('42501');
  });

  // Migration 0101: the UPDATE grant on source is value-limited by the source_guard trigger (23514, not 42501).
  it('rejects a source change the source_guard trigger forbids with 23514', async () => {
    const a = await fixture();
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE customers SET source = 'zalo_sync' WHERE tenant_id = ${a.tenantId}`,
        ),
      ),
    ).toBe('23514');
  });

  it.each([
    ['customers', 'name_fold'],
    ['customer_identities', 'phone_tail'],
  ])('cannot UPDATE generated %s.%s to a non-DEFAULT value', async (table, column) => {
    const a = await fixture();
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)} WHERE tenant_id = ${a.tenantId}`,
        ),
      ),
    ).toBe('428C9');
  });

  // The fixture has only zalo_uid identities: delete_guard rejects their deletion.
  it.each(tables.filter((table) => table !== 'customer_assignees'))(
    'cannot DELETE %s',
    async (table) => {
      const a = await fixture();
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`DELETE FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`,
          ),
        ),
      ).toBe('42501');
    },
  );

  it('can DELETE customer_assignees', async () => {
    const a = await fixture();
    const result = await asApp(a.tenantId, sql`DELETE FROM customer_assignees`);
    expect(result.rowCount).toBe(1);
  });

  it('read upsert advances its marker and never moves it back', async () => {
    const a = await fixture();
    for (const marker of ['2026-11-03T00:00:00Z', '2026-11-01T00:00:00Z']) {
      const result = await asApp(
        a.tenantId,
        sql`
        INSERT INTO conversation_reads (tenant_id, conversation_id, user_id, last_read_at)
        VALUES (${a.tenantId}, ${a.conversationId}, ${a.userId}, ${marker}::timestamptz)
        ON CONFLICT (tenant_id, conversation_id, user_id) DO UPDATE
        SET last_read_at = GREATEST(conversation_reads.last_read_at, excluded.last_read_at), updated_at = now()
        RETURNING last_read_at`,
      );
      expect(result.rows.map((row) => new Date(String(row.last_read_at)).toISOString())).toEqual([
        '2026-11-03T00:00:00.000Z',
      ]);
    }
  });

  it('Q-07: same uid across accounts creates two customers; duplicate per account fails', async () => {
    const a = await fixture();
    const secondCustomerId = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx.insert(customers).values({
        id: secondCustomerId,
        tenantId: a.tenantId,
        source: 'zalo',
      });
      await tx.insert(customerIdentities).values({
        tenantId: a.tenantId,
        customerId: secondCustomerId,
        channelAccountId: a.account2Id,
        kind: 'zalo_uid',
        value: 'same',
      });
    });
    const rows = await asApp(
      a.tenantId,
      sql`SELECT customer_id FROM customer_identities WHERE tenant_id = ${a.tenantId} AND value = 'same' ORDER BY customer_id`,
    );
    expect(rows.rows.map((row) => row.customer_id).sort()).toEqual(
      [a.customerId, secondCustomerId].sort(),
    );
    expect(
      (
        await asApp(
          a.tenantId,
          sql`SELECT id FROM customers WHERE id IN (${a.customerId}, ${secondCustomerId})`,
        )
      ).rows,
    ).toHaveLength(2);
    expect(
      await sqlState(
        withTenant(a.tenantId, (tx) =>
          tx.insert(customerIdentities).values({
            tenantId: a.tenantId,
            customerId: secondCustomerId,
            channelAccountId: a.accountId,
            kind: 'zalo_uid',
            value: 'same',
          }),
        ),
      ),
    ).toBe('23505');
  });

  it('group threads need no customer; user threads require one', async () => {
    const a = await fixture();
    const group = await withTenant(a.tenantId, (tx) =>
      tx
        .insert(conversations)
        .values({
          tenantId: a.tenantId,
          channelAccountId: a.accountId,
          branchId: a.branchId,
          threadType: 'group',
          threadId: 'same',
          title: 'Group',
          statusAt: new Date(),
          lastMessageAt: new Date(),
        })
        .returning(),
    );
    expect(group[0]?.customerId).toBeNull();
    expect(group[0]?.status).toBe('new');
    expect(
      await sqlState(
        withTenant(a.tenantId, (tx) =>
          tx.insert(conversations).values({
            tenantId: a.tenantId,
            channelAccountId: a.accountId,
            branchId: a.branchId,
            threadType: 'user',
            threadId: 'missing',
            statusAt: new Date(),
            lastMessageAt: new Date(),
          }),
        ),
      ),
    ).toBe('23514');
  });

  it('B cannot see/update A rows, insert A tenant_id, or reference A ids', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of tables) {
      const result = await asApp(
        b.tenantId,
        sql`SELECT 1 FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`,
      );
      expect(result.rows).toEqual([]);
    }
    for (const [table, column] of [
      ['customers', 'display_name'],
      ['conversations', 'title'],
      ['conversation_reads', 'last_read_at'],
    ] as const) {
      const result = await asApp(
        b.tenantId,
        sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)} WHERE tenant_id = ${a.tenantId}`,
      );
      expect(result.rowCount).toBe(0);
    }
    // Assignees and identities have no UPDATE privilege, even for rows hidden by RLS.
    for (const statement of [
      sql`INSERT INTO customers (id,tenant_id,source) VALUES (${uuidv7()},${a.tenantId},'zalo')`,
      sql`INSERT INTO customer_identities (id,tenant_id,customer_id,channel_account_id,kind,value) VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.accountId},'zalo_uid','other')`,
      sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at) VALUES (${uuidv7()},${a.tenantId},${a.accountId},${a.branchId},'user','other',${a.customerId},now(),now())`,
      sql`INSERT INTO conversation_reads (tenant_id,conversation_id,user_id,last_read_at) VALUES (${a.tenantId},${a.conversationId},${a.userId},now())`,
    ]) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('42501');
    }
    for (const statement of [
      sql`INSERT INTO customer_identities (id,tenant_id,customer_id,channel_account_id,kind,value) VALUES (${uuidv7()},${b.tenantId},${a.customerId},${b.accountId},'zalo_uid','other')`,
      sql`INSERT INTO customer_identities (id,tenant_id,customer_id,channel_account_id,kind,value) VALUES (${uuidv7()},${b.tenantId},${b.customerId},${a.accountId},'zalo_uid','other')`,
      sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at) VALUES (${uuidv7()},${b.tenantId},${a.accountId},${a.branchId},'user','other',${b.customerId},now(),now())`,
      sql`INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at) VALUES (${uuidv7()},${b.tenantId},${b.accountId},${b.branchId},'user','other',${a.customerId},now(),now())`,
      sql`INSERT INTO conversation_reads (tenant_id,conversation_id,user_id,last_read_at) VALUES (${b.tenantId},${a.conversationId},${b.userId},now())`,
    ]) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('23503');
    }
  });
});

it.each(tables)('spa_platform cannot SELECT %s', async (table) => {
  const a = await fixture();
  expect(
    await sqlState(
      withPlatformTenant(a.tenantId, (tx) =>
        tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`),
      ),
    ),
  ).toBe('42501');
});

// Column INSERT grants require explicit SQL: Drizzle insert() also lists created_at.
describe('assignee history and response events as spa_app', () => {
  const events = [
    ['customer_assignee_events', 'kind'],
    ['conversation_response_events', 'origin'],
  ] as const;

  function insertEvent(
    a: Awaited<ReturnType<typeof fixture>>,
    table: string,
    tenantId = a.tenantId,
    stamped = false,
  ) {
    const stampColumn = stamped ? sql`, created_at` : sql``;
    const stampValue = stamped ? sql`, now()` : sql``;
    return table === 'customer_assignee_events'
      ? sql`INSERT INTO customer_assignee_events
          (id, tenant_id, customer_id, user_id, kind, action, source, actor_user_id, conversation_id${stampColumn})
          VALUES (${uuidv7()}, ${tenantId}, ${a.customerId}, ${a.userId}, 'sale', 'assigned', 'system', NULL, ${a.conversationId}${stampValue})`
      : sql`INSERT INTO conversation_response_events
          (id, tenant_id, conversation_id, branch_id, inbound_at, responded_at, responder_user_id, origin, response_seconds${stampColumn})
          VALUES (${uuidv7()}, ${tenantId}, ${a.conversationId}, ${a.branchId}, now(), now(), ${a.userId}, 'staff', 0${stampValue})`;
  }

  it.each(events)('%s supports only explicit append and tenant reads', async (table, column) => {
    const a = await fixture();
    const b = await fixture();
    expect((await asApp(a.tenantId, insertEvent(a, table))).rowCount).toBe(1);
    expect(
      (await asApp(a.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`)).rows,
    ).toHaveLength(1);
    expect(
      (await asApp(b.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`)).rows,
    ).toHaveLength(0);
    expect(await sqlState(asApp(a.tenantId, insertEvent(a, table, a.tenantId, true)))).toBe(
      '42501',
    );
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
        ),
      ),
    ).toBe('42501');
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM ${sql.identifier(table)}`))).toBe(
      '42501',
    );
    const error = await failureOf(() => asApp(a.tenantId, insertEvent(a, table, b.tenantId)));
    expect(errorSqlState(error)).toBe('42501');
  });
});
