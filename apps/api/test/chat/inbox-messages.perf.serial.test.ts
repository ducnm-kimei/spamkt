// S2-13c: container benchmark of the message page and of the conversation list with unread counts
// over 10,000 conversations and 1,000,000 messages (INBOX_PERF_FULL=1; a third of that by default) (serial project).
// Everything is written in ONE withTenant transaction that is rolled back by throwing a sentinel at
// the end: nothing is left behind and repeated runs do not accumulate rows (only the bare tenant
// row stays, as in every suite). The messages go in 10 INSERT … SELECT generate_series batches of
// 100,000 with synchronous_commit off: a heavy write load on the dev disk (OrbStack on an external
// drive), kept to one transaction that never commits. Plans and timings are those of uncommitted
// rows (spa_app cannot ANALYZE tables it does not own).
import { type Scope } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { type ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import { decodeInboxCursor } from '../../src/modules/chat/inbox-cursor.js';
import {
  buildConversationListQuery,
  listConversations,
} from '../../src/modules/chat/inbox.repository.js';
import {
  buildMessagePageQuery,
  listMessages,
} from '../../src/modules/chat/message-page.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

// Default: a third of the full benchmark (3,000 conversations, 300,000 messages, still 100 per
// conversation) so the shared dev host does not time out; INBOX_PERF_FULL=1 runs the full
// 10,000 conversations and 1,000,000 messages. Re-measure at full size before go-live (S8).
const FULL = process.env.INBOX_PERF_FULL === '1';
const CONVERSATIONS = FULL ? 10_000 : 3_000;
const BATCH = 100_000;
const BATCHES = FULL ? 10 : 3; // 1,000,000 or 300,000 messages, 100 per conversation
class Rollback extends Error {}
/** Nearest-rank percentile of a copy; the measured arrays are never reordered. */
const percentile = (times: readonly number[], p: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]!;
const all: Scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });

type PlanNode = Record<string, unknown>;
function nodesOf(plan: unknown): PlanNode[] {
  if (Array.isArray(plan)) return plan.flatMap(nodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as PlanNode;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}
const isMessages = (n: PlanNode) =>
  typeof n['Relation Name'] === 'string' && n['Relation Name'].startsWith('messages');

async function explain(tx: Tx, query: SQL) {
  const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`);
  const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter((n) => typeof n['Node Type'] === 'string');
  const messageIndexes = nodes
    .filter(isMessages)
    .flatMap((n) => (typeof n['Index Name'] === 'string' ? [n['Index Name']] : []));
  // As messages.test.sql section 7: each partition index must inherit the recent index.
  const foreign: string[] = [];
  for (const name of messageIndexes) {
    const { rows: ok } = await tx.execute<{ ok: boolean }>(sql`SELECT EXISTS (SELECT 1
      FROM pg_inherits WHERE inhrelid = to_regclass(${name})
        AND inhparent = 'messages_conversation_recent_idx'::regclass) AS "ok"`);
    if (ok[0]?.ok !== true) foreign.push(name);
  }
  return {
    // Printed before any assertion, so the run log always carries the plan it judged.
    shape: nodes.map((n) =>
      [n['Node Type'], n['Relation Name'], n['Index Name']].filter(Boolean).join(' '),
    ),
    nodes,
    messageIndexes,
    foreign,
  };
}

describe('inbox over 300,000 messages (1,000,000 with INBOX_PERF_FULL=1) (serial container benchmark)', () => {
  it('uses the partition indexes without Seq Scan and stays under 300 ms p95', async () => {
    const tenantId = await createTestTenant(`Inbox messages perf ${uuidv7()}`);
    const [owner, q1, q2, ca1, ca2] = Array.from({ length: 5 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
    ];
    const timings: Record<string, number> = {};
    const run = withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SET LOCAL synchronous_commit = off`);
      // Seeding 1M rows exceeds the 15 s pool statement timeout; benchmark only.
      await tx.execute(sql`SET LOCAL statement_timeout = 0`);
      await tx.insert(users).values({
        id: owner,
        tenantId,
        fullName: `Perf ${owner}`,
        email: `${uuidv7()}@spa.vn`,
        status: 'active',
      });
      for (const [branchId, accountId] of [
        [q1, ca1],
        [q2, ca2],
      ] as const) {
        await tx.insert(branches).values({ id: branchId, tenantId, name: `Perf ${branchId}` });
        const input = { id: accountId, tenantId, branchId, kind: 'zalo_personal' as const };
        const made = await createChannelAccount(tx, { ...input, createdBy: owner }, 1);
        if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      }
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
        SELECT overlay(overlay(md5(${tenantId}::text || ':u:' || n) placing '7' from 13) placing '8' from 17)::uuid, ${tenantId},
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END, 'zalo'
        FROM generate_series(1, ${CONVERSATIONS}::int) AS n`);
      // Conversation n's newest message is message n (sent now() - n * 0.8 s).
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id,
          thread_type, thread_id, customer_id, status_at, last_message_at)
        SELECT overlay(overlay(md5(${tenantId}::text || ':c:' || n) placing '7' from 13) placing '8' from 17)::uuid, ${tenantId},
          CASE WHEN n % 2 = 0 THEN ${ca1}::uuid ELSE ${ca2}::uuid END,
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END,
          'user', 'perf-' || n, overlay(overlay(md5(${tenantId}::text || ':u:' || n) placing '7' from 13) placing '8' from 17)::uuid, now(),
          now() - n * interval '0.8 second'
        FROM generate_series(1, ${CONVERSATIONS}::int) AS n`);
      for (let b = 0; b < BATCHES; b++) {
        await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
            channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
            received_at)
          SELECT gen_random_uuid(), ${tenantId}, now() - g * interval '0.8 second',
            overlay(overlay(md5(${tenantId}::text || ':c:' || ((g - 1) % ${CONVERSATIONS} + 1)) placing '7' from 13) placing '8' from 17)::uuid,
            CASE WHEN ((g - 1) % ${CONVERSATIONS} + 1) % 2 = 0 THEN ${ca1}::uuid
              ELSE ${ca2}::uuid END,
            'inbound', 'customer', 'webchat', 'text', 'perf', 'perf-' || g, now()
          FROM generate_series(${b * BATCH + 1}::int, ${(b + 1) * BATCH}::int) AS g`);
      }
      // Half the conversations read up to just before their newest message (1 unread); the
      // other half has no marker (100 unread: the capped count walks 100 index entries).
      await tx.execute(sql`INSERT INTO conversation_reads (tenant_id, conversation_id, user_id,
          last_read_at)
        SELECT ${tenantId}, overlay(overlay(md5(${tenantId}::text || ':c:' || n) placing '7' from 13) placing '8' from 17)::uuid, ${owner},
          now() - n * interval '0.8 second' - interval '1 second'
        FROM generate_series(2, ${CONVERSATIONS}::int, 2) AS n`);

      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT overlay(overlay(md5(${tenantId}::text || ':c:1') placing '7' from 13) placing '8' from 17)::uuid::text AS "id"`,
      );
      const target = rows[0]!.id;
      const access: ConversationAccess = { userId: owner, view: all, queue: all };
      const first = await listMessages(tx, access, target, { limit: 30 });
      expect(first.rows).toHaveLength(30);
      const after = decodeInboxCursor(first.nextCursor!)!;
      // Other suites share this database and leave a few rows (or none) in neighbouring monthly
      // partitions: the planner rightly seq-scans those (cost ~5). The no-Seq-Scan rule is about
      // the partitions that hold the seeded messages, found from the seeded tenant's own rows.
      const seeded = new Set(
        (
          await tx.execute<{
            relname: string;
          }>(sql`SELECT DISTINCT tableoid::regclass::text AS relname
            FROM messages WHERE tenant_id = ${tenantId}`)
        ).rows.map((r) => r.relname),
      );
      const plans = {
        'messages first page': await explain(
          tx,
          buildMessagePageQuery(tx, target, { limit: 30 }).getSQL(),
        ),
        'messages with cursor': await explain(
          tx,
          buildMessagePageQuery(tx, target, { after, limit: 30 }).getSQL(),
        ),
        'conversation list': await explain(
          tx,
          buildConversationListQuery(tx, access, undefined, {
            filters: {},
            limit: 30,
            slaMinutes: 15,
          }).getSQL(),
        ),
      };
      const printed = Object.entries(plans).map(([name, p]) => [name, p.shape, p.foreign]);
      console.info('inbox messages plans', JSON.stringify(printed));
      for (const [name, plan] of Object.entries(plans)) {
        expect(plan.messageIndexes.length, name).toBeGreaterThan(0);
        expect(plan.foreign, name).toEqual([]);
        const seq = plan.nodes.filter(
          (n) =>
            n['Node Type'] === 'Seq Scan' &&
            (n['Relation Name'] === 'conversations' || seeded.has(String(n['Relation Name']))) &&
            (isMessages(n) || n['Relation Name'] === 'conversations'),
        );
        expect(seq, name).toEqual([]);
      }
      // S15-19: over unanalyzed rows a branches-first join once made the planner walk
      // conversations_branch_recent_idx and Sort every conversation (p95 370 ms). The list
      // must come from an ordered recent index with LIMIT: never a Sort.
      expect(
        plans['conversation list'].nodes.some((n) => n['Node Type'] === 'Sort'),
        'conversation list',
      ).toBe(false);
      // The exact plan shape (no Sort over the message pages) is only stable at full size: with
      // fewer rows the planner may sort, so the lighter default checks the timings and the
      // no-Seq-Scan rule above, and INBOX_PERF_FULL=1 re-checks the shape.
      for (const name of FULL ? (['messages first page', 'messages with cursor'] as const) : []) {
        expect(
          plans[name].nodes.some((n) => n['Node Type'] === 'Sort'),
          name,
        ).toBe(false);
        expect(
          plans[name].nodes.some((n) => n['Node Type'] === 'Seq Scan'),
          name,
        ).toBe(false);
      }
      const listIndexes = plans['conversation list'].nodes
        .filter((n) => n['Relation Name'] === 'conversations')
        .map((n) => n['Index Name']);
      // Both are ordered indexes (no Sort, no Seq Scan above); at the lighter default size the
      // planner may pick the branch one, at full size it must be the plain recent index.
      if (FULL) expect(listIndexes).toContain('conversations_recent_idx');
      else
        expect(
          listIndexes.some((i) => /^conversations_(branch_)?recent_idx$/.test(String(i))),
        ).toBe(true);

      const page = { filters: {}, limit: 30, slaMinutes: 15 };
      const cases: [string, () => Promise<unknown>][] = [
        ['listMessages', () => listMessages(tx, access, target, { limit: 30 })],
        ['listConversations', () => listConversations(tx, access, undefined, page)],
      ];
      for (const [name, fn] of cases) {
        for (let i = 0; i < 3; i++) await fn();
        const times: number[] = [];
        for (let i = 0; i < 30; i++) {
          const start = performance.now();
          await fn();
          times.push(performance.now() - start);
        }
        timings[name] = percentile(times, 0.95);
      }
      const list = await listConversations(tx, access, undefined, page);
      expect(list.rows).toHaveLength(30);
      expect(list.rows.some((r) => r.unreadCount === 100)).toBe(true);
      expect(list.rows.some((r) => r.unreadCount === 1)).toBe(true);
      throw new Rollback();
    });
    // Any other error (a failed expectation included) is the real failure: rethrow it.
    const outcome = await run.then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(outcome instanceof Rollback)) {
      throw outcome instanceof Error ? outcome : new Error('TRANSACTION_NOT_ROLLED_BACK');
    }
    console.info('inbox messages p95 ms', JSON.stringify(timings));
    for (const [name, p95] of Object.entries(timings)) expect(p95, name).toBeLessThan(300);
  }, 600_000);
});
