// S2-13a: container benchmark of the inbox list over 10,000 conversations (serial project).
// Everything (users, branches, accounts, 10,000 customers and conversations) is written in ONE
// withTenant transaction that is rolled back by throwing a sentinel at the end: nothing is left
// behind and repeated runs do not accumulate rows (only the bare tenant row stays, as in every
// suite: tenants are never deleted). The plans and timings are those of uncommitted rows.
import { type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { type ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import {
  buildConversationListQuery,
  type InboxListOptions,
  listConversations,
} from '../../src/modules/chat/inbox.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const COUNT = 10_000;
class Rollback extends Error {}
/** Nearest-rank percentile of a copy; the measured arrays are never reordered. */
const percentile = (times: readonly number[], p: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]!;
const scope = (p: { all?: boolean; branches?: string[]; assigned?: boolean }): Scope =>
  verifiedScope({
    all: p.all ?? false,
    branchIds: [...(p.branches ?? [])].sort(),
    assigned: p.assigned ?? false,
    own: false,
  });

type PlanNode = Record<string, unknown>;
function nodesOf(plan: unknown): PlanNode[] {
  if (Array.isArray(plan)) return plan.flatMap(nodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as PlanNode;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}

async function explain(tx: Tx, a: ConversationAccess, options: InboxListOptions) {
  const query = buildConversationListQuery(tx, a, undefined, options).getSQL();
  const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`);
  const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter((n) => typeof n['Node Type'] === 'string');
  const onConversations = nodes.filter((n) => n['Relation Name'] === 'conversations');
  return {
    // Printed before any assertion, so the run log always carries the plan it judged.
    shape: nodes.map((n) =>
      [n['Node Type'], n['Relation Name'], n['Index Name']].filter(Boolean).join(' '),
    ),
    conversationIndexes: onConversations.flatMap((n) =>
      typeof n['Index Name'] === 'string' ? [n['Index Name']] : [],
    ),
    seqOnConversations: onConversations.some((n) => n['Node Type'] === 'Seq Scan'),
    sort: nodes.some((n) => n['Node Type'] === 'Sort'),
  };
}

// The requirement is an ordered keyset walk on a (tenant, …, last_message_at DESC, id DESC) index.
// Which of the three the planner picks for a filter is its cost choice (e.g. recent_idx plus a
// branch_id filter when one branch holds half the rows): any of them satisfies it.
const RECENT_INDEXES = [
  'conversations_recent_idx',
  'conversations_branch_recent_idx',
  'conversations_account_recent_idx',
];

describe('inbox list over 10,000 conversations (serial container benchmark)', () => {
  it('uses the recent indexes without Seq Scan or Sort and stays under 300 ms p95', async () => {
    const tenantId = await createTestTenant(`Inbox perf ${uuidv7()}`);
    const [owner, sale, q1, q2, ca1, ca2] = Array.from({ length: 6 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const queueOnlyUser = uuidv7();
    const timings: Record<string, number> = {};
    const filterPlans: Record<string, string[]> = {};
    const run = withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SET LOCAL synchronous_commit = off`);
      await tx.insert(users).values(
        [owner, sale, queueOnlyUser].map((id) => ({
          id,
          tenantId,
          fullName: `Perf ${id}`,
          email: `${uuidv7()}@spa.vn`,
          status: 'active' as const,
        })),
      );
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
        SELECT md5(${tenantId}::text || ':' || n)::uuid, ${tenantId},
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END, 'zalo'
        FROM generate_series(1, ${COUNT}::int) AS n`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id,
          thread_type, thread_id, customer_id, status_at, last_message_at)
        SELECT gen_random_uuid(), ${tenantId},
          CASE WHEN n % 2 = 0 THEN ${ca1}::uuid ELSE ${ca2}::uuid END,
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END,
          'user', 'perf-' || n, md5(${tenantId}::text || ':' || n)::uuid, now(),
          now() - n * interval '1 second'
        FROM generate_series(1, ${COUNT}::int) AS n`);

      const all = scope({ all: true });
      const ownerAccess: ConversationAccess = { userId: owner, view: all, queue: all };
      const page = { filters: {}, limit: 30, slaMinutes: 15 };
      // The rows are uncommitted and spa_app cannot ANALYZE (not the owner), so the planner costs
      // them from whatever statistics the shared test database holds; with stale ones it sometimes
      // drives from branches and sorts. Discourage Sort only while explaining: a Sort still shows
      // up when no recent index can deliver the order, which is the regression guarded here. The
      // timings below run with the default planner settings.
      await tx.execute(sql`SET LOCAL enable_sort = off`);
      const plans = {
        'no filter': await explain(tx, ownerAccess, page),
        'branch filter': await explain(tx, { ...ownerAccess, branchFilter: [q1] }, page),
        'channel account filter': await explain(tx, ownerAccess, {
          ...page,
          filters: { channelAccountId: ca1 },
        }),
      };
      await tx.execute(sql`SET LOCAL enable_sort = on`);
      console.info('inbox list plans', JSON.stringify(plans));
      for (const [name, plan] of Object.entries(plans)) {
        expect(plan.conversationIndexes.length, name).toBeGreaterThan(0);
        for (const index of plan.conversationIndexes) {
          expect(RECENT_INDEXES, name).toContain(index);
        }
        expect(plan.seqOnConversations, name).toBe(false);
        expect(plan.sort, name).toBe(false);
      }

      const cases: [string, ConversationAccess][] = [
        ['owner all', ownerAccess],
        [
          'sale assigned only, no assignment',
          { userId: sale, view: scope({ assigned: true }), queue: undefined },
        ],
        [
          'sale assigned + queue q1',
          { userId: sale, view: scope({ assigned: true }), queue: scope({ branches: [q1] }) },
        ],
      ];
      for (const [name, a] of cases) {
        for (let i = 0; i < 3; i++) await listConversations(tx, a, undefined, page);
        const times: number[] = [];
        for (let i = 0; i < 30; i++) {
          const start = performance.now();
          await listConversations(tx, a, undefined, page);
          times.push(performance.now() - start);
        }
        timings[name] = percentile(times, 0.95);
      }
      // S3-02b, decision 11: exercise the anti-join when almost every customer has a Sale.
      await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        SELECT ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, ${sale}, 'sale'
        FROM generate_series(1, ${COUNT}::int) AS n WHERE n % 20 <> 0`);
      // spa_app is not the table owner or a database owner on PostgreSQL 16:
      // ANALYZE would be skipped. Keep the production role for this benchmark.
      const assignedCases: [string, ConversationAccess][] = [
        [
          'sale assigned + queue q1, 95% assigned',
          { userId: sale, view: scope({ assigned: true }), queue: scope({ branches: [q1] }) },
        ],
        [
          'queue q1 only, 95% assigned',
          { userId: queueOnlyUser, view: undefined, queue: scope({ branches: [q1] }) },
        ],
      ];
      for (const [name, a] of assignedCases) {
        for (let i = 0; i < 3; i++) await listConversations(tx, a, undefined, page);
        const times: number[] = [];
        for (let i = 0; i < 30; i++) {
          const start = performance.now();
          await listConversations(tx, a, undefined, page);
          times.push(performance.now() - start);
        }
        timings[name] = percentile(times, 0.95);
        console.info('inbox list 95% assigned p95 ms', name, timings[name]);
        expect(timings[name], name).toBeLessThan(300);
      }
      // S3-17a; US-INB-17; brainstorm §3.1/§5: the unread EXISTS and the tag EXISTS plus the
      // customer.view scope inside the same list query. One inbound message on every 10th
      // conversation, a tag on every 7th customer. Plans are printed with the timings; p95 judged below (< 300 ms).
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, zalo_msg_id, received_at)
        SELECT gen_random_uuid(), c.tenant_id, now(), c.id, c.channel_account_id, 'inbound',
          'customer', 'webchat', 'text', 'z-' || c.id::text, now()
        FROM conversations c
        WHERE c.tenant_id = ${tenantId} AND substring(c.thread_id from 6)::int % 10 = 0`);
      const tagId = uuidv7();
      await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
        VALUES (${tagId}, ${tenantId}, 'Perf', 'rose')`);
      await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
        SELECT ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, ${tagId}, ${owner}
        FROM generate_series(1, ${COUNT}::int) AS n WHERE n % 7 = 0`);
      const tagAll = { id: tagId, customerScope: { userId: owner, scope: all } };
      const tagAssigned = {
        id: tagId,
        customerScope: { userId: sale, scope: scope({ assigned: true }) },
      };
      const saleAccess: ConversationAccess = {
        userId: sale,
        view: scope({ assigned: true }),
        queue: scope({ branches: [q1] }),
      };
      const filterCases: [string, ConversationAccess, InboxListOptions][] = [
        ['owner unread=true', ownerAccess, { ...page, filters: { unread: true } }],
        ['owner tagId', ownerAccess, { ...page, filters: { tag: tagAll } }],
        [
          'sale tagId, customer.view assigned',
          saleAccess,
          { ...page, filters: { tag: tagAssigned } },
        ],
        [
          'owner unread=true + tagId',
          ownerAccess,
          { ...page, filters: { unread: true, tag: tagAll } },
        ],
      ];
      for (const [name, a, options] of filterCases) {
        filterPlans[name] = (await explain(tx, a, options)).shape;
        for (let i = 0; i < 3; i++) await listConversations(tx, a, undefined, options);
        const times: number[] = [];
        for (let i = 0; i < 30; i++) {
          const start = performance.now();
          await listConversations(tx, a, undefined, options);
          times.push(performance.now() - start);
        }
        timings[name] = percentile(times, 0.95);
      }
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
    console.info('inbox list p95 ms', JSON.stringify(timings), JSON.stringify(filterPlans));
    for (const [name, p95] of Object.entries(timings)) expect(p95, name).toBeLessThan(300);
  }, 300_000);
});
