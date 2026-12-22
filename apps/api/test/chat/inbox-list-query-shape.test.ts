import { QueryBuilder } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  buildConversationListQuery,
  type InboxListOptions,
} from '../../src/modules/chat/inbox.repository.js';
import type { ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import type { Tx } from '../../src/platform/db/index.js';

// SQL text only, no database.
const qb = new QueryBuilder() as unknown as Tx;
const all = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
const access: ConversationAccess = { userId: uuidv7(), view: all, queue: all };

const cases: [string, InboxListOptions['filters']][] = [
  ['no filter', {}],
  ['status', { status: 'open' }],
  ['queue', { queue: 'unassigned' }],
  ['unread', { unread: true }],
  ['sla', { sla: 'overdue' }],
  ['assignee', { assigneeUserId: uuidv7() }],
  ['channel account', { channelAccountId: uuidv7() }],
];

describe('inbox list query shape', () => {
  it.each(cases)(
    'list query for %s selects the branch name by sub-select, with no branches join',
    (_name, filters) => {
      const { sql } = buildConversationListQuery(qb, access, undefined, {
        filters,
        limit: 30,
        slaMinutes: 15,
      }).toSQL();
      expect(sql).not.toMatch(/join\s+"branches"/i);
      expect(sql).toMatch(
        /\(SELECT b\.name FROM branches b\s+WHERE b\.tenant_id = "conversations"\."tenant_id" AND b\.id = "conversations"\."branch_id"\)/,
      );
      // S27-01a: the group name is a sub-select on channel_contacts, never a join.
      expect(sql).not.toMatch(/join\s+"channel_contacts"/i);
      expect(sql).toMatch(
        /FROM channel_contacts c WHERE c\.tenant_id = "conversations"\."tenant_id"/,
      );
      expect(sql).toMatch(/c\.kind = 'group'/);
      // Customer and read marker: one lateral probe per row (a plain join is quadratic with no
      // statistics).
      expect(sql).toMatch(
        /left join LATERAL \(SELECT \* FROM "customers"[^]*OFFSET 0\) AS "customers"/,
      );
      expect(sql).toMatch(
        /left join LATERAL[^]*FROM "conversation_reads"[^]*OFFSET 0\) AS "conversation_reads"/,
      );
    },
  );

  // S15-20: a bare EXISTS in WHERE is pulled up into a semi-join over messages whose join order
  // follows row estimates; over unanalyzed rows it rescanned messages per conversation (p95 > 300ms
  // with unread + tag). `(EXISTS (...)) IS TRUE` stays a correlated index probe.
  it('keeps the unread filter a correlated sub-plan, never a pulled-up semi-join', () => {
    const { sql } = buildConversationListQuery(qb, access, undefined, {
      filters: { unread: true },
      limit: 30,
      slaMinutes: 15,
    }).toSQL();
    const where = sql.slice(sql.search(/\swhere\s/i));
    expect(where).toMatch(/\(EXISTS \(SELECT 1 FROM messages m[\s\S]*?\)\) IS TRUE/);
  });
});
