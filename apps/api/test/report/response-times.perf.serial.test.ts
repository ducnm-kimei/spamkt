// S3-16e; US-INB-15; brainstorm §3.8, §5; invariants 1, 2: container benchmark of the response time
// report over 10,000 conversations (RESPONSE_PERF_FULL=1; 3,000 by default) on two branches, 10
// first responses each spread over 90 days, 5% still waiting (serial project). Everything is
// written in ONE withTenant transaction rolled back by a sentinel at the end (as
// inbox-messages.perf.serial.test.ts). No message is seeded: the report never reads `messages`,
// which EXPLAIN (FORMAT JSON) asserts on every node of the plan.
import { type Scope } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { verifiedScope, type ScopeAccess } from '../../src/modules/rbac/scope-sql.js';
import {
  buildResponseTimeReportQuery,
  type ReportRange,
  responseTimeReport,
  withoutNestedLoops,
} from '../../src/modules/report/response-times.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const FULL = process.env.RESPONSE_PERF_FULL === '1';
const CONVERSATIONS = FULL ? 10_000 : 3_000;
const EVENTS_PER_CONVERSATION = 10;
const RUNS = 20;
class Rollback extends Error {}
/** Nearest-rank percentile of a copy; the measured arrays are never reordered. */
const percentile = (times: readonly number[], p: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]!;
const uuidOf = (tenantId: string, tag: string) =>
  sql`overlay(overlay(md5(${tenantId}::text || ${tag}::text || n) placing '7' from 13) placing '8' from 17)::uuid`;

type PlanNode = Record<string, unknown>;
function nodesOf(plan: unknown): PlanNode[] {
  if (Array.isArray(plan)) return plan.flatMap(nodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as PlanNode;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}

/** EXPLAIN (FORMAT JSON) of `query` as responseTimeReport runs it (inside withoutNestedLoops). */
async function explain(tx: Tx, query: SQL) {
  const { rows } = await withoutNestedLoops(tx, () =>
    tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`),
  );
  const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter((n) => typeof n['Node Type'] === 'string');
  return {
    shape: nodes.map((n) =>
      [n['Node Type'], n['Relation Name'], n['Index Name']].filter(Boolean).join(' '),
    ),
    relations: nodes.flatMap((n) =>
      typeof n['Relation Name'] === 'string' ? [n['Relation Name']] : [],
    ),
    // S15-26a: per-row subplans (`SubPlan N`, `hashed SubPlan N`); InitPlans run once.
    perRow: nodes.flatMap((n) =>
      n['Parent Relationship'] === 'SubPlan' ? [String(n['Subplan Name'])] : [],
    ),
    // S15-26a: a nested loop rescanned the tenant's conversations per event (7 s in the gate).
    nestedLoops: nodes.filter((n) => n['Node Type'] === 'Nested Loop').length,
  };
}

/** EXPLAIN (ANALYZE, BUFFERS) text of `query`, for the run log. */
async function explainAnalyze(tx: Tx, query: SQL): Promise<string> {
  const { rows } = await withoutNestedLoops(tx, () =>
    tx.execute<{ 'QUERY PLAN': string }>(sql`EXPLAIN (ANALYZE, BUFFERS) ${query}`),
  );
  return rows.map((r) => r['QUERY PLAN']).join('\n');
}

describe('response time report over 3,000 conversations (10,000 with RESPONSE_PERF_FULL=1) (serial container benchmark)', () => {
  it('never reads messages and stays under 300 ms p95 for 30 days, scopes all and branch', async () => {
    const tenantId = await createTestTenant(`Response perf ${uuidv7()}`);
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
      await tx.execute(sql`SET LOCAL statement_timeout = 0`); // seeding only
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
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        SELECT ${uuidOf(tenantId, ':u:')}, ${tenantId}, 'zalo'
        FROM generate_series(1, ${CONVERSATIONS}::int) AS n`);
      // Every 20th conversation (5%) still waits, since a day of the last 30 days.
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id,
          thread_type, thread_id, customer_id, status_at, last_message_at, awaiting_reply_since)
        SELECT ${uuidOf(tenantId, ':c:')}, ${tenantId},
          CASE WHEN n % 2 = 0 THEN ${ca1}::uuid ELSE ${ca2}::uuid END,
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END,
          'user', 'perf-' || n, ${uuidOf(tenantId, ':u:')}, now(), now(),
          CASE WHEN n % 20 = 0 THEN now() - (n % 30) * interval '1 day' - interval '1 hour' END
        FROM generate_series(1, ${CONVERSATIONS}::int) AS n`);
      // Response k of conversation n: day k * 9 + n % 9 before now (0..89, distinct per k), up to
      // an hour to answer; every 5th from the spa phone (other_device), the rest by `owner`.
      await tx.execute(sql`INSERT INTO conversation_response_events (id, tenant_id,
          conversation_id, branch_id, inbound_at, responded_at, responder_user_id, origin,
          response_seconds)
        SELECT gen_random_uuid(), ${tenantId}, ${uuidOf(tenantId, ':c:')},
          CASE WHEN n % 2 = 0 THEN ${q1}::uuid ELSE ${q2}::uuid END,
          now() - (k * 9 + n % 9) * interval '1 day' - (n % 600) * interval '1 minute',
          now() - (k * 9 + n % 9) * interval '1 day' - (n % 600) * interval '1 minute'
            + ((n * 7 + k * 13) % 3600) * interval '1 second',
          CASE WHEN (n + k) % 5 = 0 THEN NULL ELSE ${owner}::uuid END,
          CASE WHEN (n + k) % 5 = 0 THEN 'other_device' ELSE 'staff' END,
          (n * 7 + k * 13) % 3600
        FROM generate_series(1, ${CONVERSATIONS}::int) AS n,
          generate_series(0, ${EVENTS_PER_CONVERSATION - 1}::int) AS k`);

      const { rows } = await tx.execute<{ start: string; end: string }>(sql`SELECT
          to_char((now() - interval '30 days') AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "start",
          to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "end"`);
      const range: ReportRange = rows[0]!;
      const scopes: Record<string, Scope> = {
        all: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
        branch: verifiedScope({ all: false, branchIds: [q1], assigned: false, own: false }),
      };
      const accesses = Object.fromEntries(
        Object.entries(scopes).map(([name, scope]) => [name, { userId: owner, scope }]),
      ) as Record<string, ScopeAccess>;
      const plans: Record<string, Awaited<ReturnType<typeof explain>>> = {};
      for (const [name, access] of Object.entries(accesses)) {
        plans[name] = await explain(tx, buildResponseTimeReportQuery(access, range, 15));
      }
      // Printed before any assertion, so the run log always carries the plan it judged.
      console.info(
        'response time report plans',
        JSON.stringify(Object.entries(plans).map(([name, p]) => [name, p.shape])),
      );
      for (const [name, plan] of Object.entries(plans)) {
        expect(plan.relations, name).toContain('conversation_response_events');
        expect(
          plan.relations.filter((r) => r.startsWith('messages')),
          name,
        ).toEqual([]);
        // S15-26a: the scope's account set is an InitPlan, never a per-row SubPlan.
        expect(plan.perRow, name).toEqual([]);
        // S15-26a: events join conversations by hash or merge join, never a nested loop.
        expect(plan.nestedLoops, name).toBe(0);
      }

      const all = await responseTimeReport(tx, accesses.all!, range, 15);
      const branch = await responseTimeReport(tx, accesses.branch!, range, 15);
      expect(all.totals.answered).toBeGreaterThan(0);
      expect(all.totals.overdueOpen).toBeGreaterThan(0);
      expect(all.byChannelAccount).toHaveLength(2);
      expect(branch.byChannelAccount.map((r) => r.channelAccountId)).toEqual([ca1]);
      expect(branch.totals.answered).toBeLessThan(all.totals.answered);

      for (const [name, access] of Object.entries(accesses)) {
        for (let i = 0; i < 3; i++) await responseTimeReport(tx, access, range, 15);
        const times: number[] = [];
        for (let i = 0; i < RUNS; i++) {
          const start = performance.now();
          await responseTimeReport(tx, access, range, 15);
          times.push(performance.now() - start);
        }
        timings[name] = percentile(times, 0.95);
      }
      // S15-26a: the slowest scope's actual plan (timings, loops, buffers), always logged.
      const [slowest] = Object.entries(timings).sort((a, b) => b[1] - a[1])[0]!;
      console.info(
        `response time report EXPLAIN (ANALYZE, BUFFERS) of the slowest scope: ${slowest}\n` +
          (await explainAnalyze(tx, buildResponseTimeReportQuery(accesses[slowest]!, range, 15))),
      );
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
    console.info('response time report p95 ms', JSON.stringify(timings));
    for (const [name, p95] of Object.entries(timings)) expect(p95, name).toBeLessThan(300);
  }, 600_000);
});
