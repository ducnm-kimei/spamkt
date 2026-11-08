// S3-02b, migration 0043: real spa_app grants and FORCE RLS.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users, customers, conversations } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { errorSqlState, failureOf, sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const tables = [
  'internal_notes',
  'internal_note_mentions',
  'quick_replies',
  'notifications',
] as const;

async function fixture() {
  const tenantId = await createTestTenant('Notes replies notifications');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const noteId = uuidv7();
  const replyId = uuidv7();
  const notificationId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    const result = await createChannelAccount(
      tx,
      { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
      1,
    );
    expect(result).toEqual({ ok: true, id: accountId });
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
      statusAt: new Date(),
      lastMessageAt: new Date(),
    });
    // INSERT is column-granted; Drizzle's broad insert would name forbidden timestamps.
    await tx.execute(sql`INSERT INTO internal_notes
      (id,tenant_id,conversation_id,branch_id,author_user_id,body)
      VALUES (${noteId},${tenantId},${conversationId},${branchId},${userId},'Note')`);
    await tx.execute(sql`INSERT INTO internal_note_mentions (tenant_id,note_id,user_id)
      VALUES (${tenantId},${noteId},${userId})`);
    await tx.execute(sql`INSERT INTO quick_replies (id,tenant_id,title,body,created_by)
      VALUES (${replyId},${tenantId},'Title','Body',${userId})`);
    await tx.execute(sql`INSERT INTO notifications
      (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
      VALUES (${notificationId},${tenantId},${userId},'mention',${conversationId},${noteId},'dedupe')`);
  });
  return { tenantId, branchId, userId, conversationId, noteId, replyId, notificationId };
}

afterAll(closeDatabase);

describe('notes replies notifications as spa_app', () => {
  it('INSERTs and SELECTs all four tables and deduplicates notifications', async () => {
    const a = await fixture();
    for (const table of tables) {
      const result = await asApp(a.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(result.rows).toHaveLength(1);
    }
    const duplicate = await asApp(
      a.tenantId,
      sql`INSERT INTO notifications (id,tenant_id,user_id,kind,dedupe_key)
        VALUES (${uuidv7()},${a.tenantId},${a.userId},'mention','dedupe')
        ON CONFLICT (tenant_id,user_id,dedupe_key) DO NOTHING`,
    );
    expect(duplicate.rowCount).toBe(0);
  });

  it.each(['created_at', 'deleted_at', 'updated_at'] as const)(
    'cannot INSERT internal_notes.%s',
    async (column) => {
      const a = await fixture();
      const denied = asApp(
        a.tenantId,
        sql`INSERT INTO internal_notes
          (id,tenant_id,conversation_id,branch_id,author_user_id,body,${sql.identifier(column)})
          VALUES (${uuidv7()},${a.tenantId},${a.conversationId},${a.branchId},${a.userId},'Note',now())`,
      );
      expect(await sqlState(denied)).toBe('42501');
    },
  );

  it.each([
    ['internal_notes', 'body'],
    ['internal_note_mentions', 'user_id'],
    ['quick_replies', 'branch_id'],
    ['quick_replies', 'created_by'],
    ['notifications', 'kind'],
    ['notifications', 'user_id'],
    ['notifications', 'dedupe_key'],
    ['notifications', 'conversation_id'],
    ['notifications', 'ref_id'],
  ] as const)('cannot UPDATE %s.%s even to itself', async (table, column) => {
    const a = await fixture();
    const error = await failureOf(() =>
      asApp(
        a.tenantId,
        sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
      ),
    );
    expect(errorSqlState(error)).toBe('42501');
  });

  it.each(['internal_notes', 'internal_note_mentions'] as const)(
    'cannot DELETE %s',
    async (table) => {
      const a = await fixture();
      const denied = asApp(a.tenantId, sql`DELETE FROM ${sql.identifier(table)}`);
      expect(await sqlState(denied)).toBe('42501');
    },
  );

  it('allows only the granted updates and quick reply/notification deletes', async () => {
    const a = await fixture();
    const deletedNote = await asApp(
      a.tenantId,
      sql`UPDATE internal_notes SET deleted_at = now(), updated_at = now()
        WHERE id = ${a.noteId}`,
    );
    expect(deletedNote.rowCount).toBe(1);
    const editedReply = await asApp(
      a.tenantId,
      sql`UPDATE quick_replies
        SET title = 'Changed', body = 'Changed body', version = version + 1, updated_at = now()
        WHERE id = ${a.replyId}`,
    );
    expect(editedReply.rowCount).toBe(1);
    const read = await asApp(
      a.tenantId,
      sql`UPDATE notifications SET read_at = now() WHERE id = ${a.notificationId}`,
    );
    expect(read.rowCount).toBe(1);
    const deletedNotification = await asApp(
      a.tenantId,
      sql`DELETE FROM notifications WHERE id = ${a.notificationId}`,
    );
    expect(deletedNotification.rowCount).toBe(1);
    const deletedReply = await asApp(
      a.tenantId,
      sql`DELETE FROM quick_replies WHERE id = ${a.replyId}`,
    );
    expect(deletedReply.rowCount).toBe(1);
  });

  it.each(tables)('%s hides A from B and rejects INSERT tenant B in context A', async (table) => {
    const a = await fixture();
    const b = await fixture();
    const hidden = await asApp(
      b.tenantId,
      sql`SELECT * FROM ${sql.identifier(table)} WHERE tenant_id = ${a.tenantId}`,
    );
    expect(hidden.rows).toHaveLength(0);
    const inserts = {
      internal_notes: sql`INSERT INTO internal_notes
          (id,tenant_id,conversation_id,branch_id,author_user_id,body)
          VALUES (${uuidv7()},${b.tenantId},${b.conversationId},${b.branchId},${b.userId},'Cross tenant')`,
      internal_note_mentions: sql`INSERT INTO internal_note_mentions (tenant_id,note_id,user_id)
          VALUES (${b.tenantId},${b.noteId},${b.userId})`,
      quick_replies: sql`INSERT INTO quick_replies (id,tenant_id,title,body,created_by)
          VALUES (${uuidv7()},${b.tenantId},'Cross tenant','Body',${b.userId})`,
      notifications: sql`INSERT INTO notifications (id,tenant_id,user_id,kind,dedupe_key)
          VALUES (${uuidv7()},${b.tenantId},${b.userId},'mention','cross-tenant')`,
    };
    expect(await sqlState(asApp(a.tenantId, inserts[table]))).toBe('42501');
  });
});
