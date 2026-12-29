// S35-03: test-only diagnostics of the conversation visibility statement (findConversationInScope)
// that the realtime fan-out runs per recipient. Counts, timings and plan node names only: nothing
// here returns or prints ids, SQL, parameters, plan conditions or error messages.
import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import pg from 'pg';
import { conversations } from '../../src/db/schema/index.js';
import {
  contactBlockedSql,
  conversationNotBlockedSql,
} from '../../src/modules/channel/blocked-contacts.js';
import {
  type ConversationAccess,
  CONVERSATION_BRANCH,
  CONVERSATION_VIEW,
  conversationScopeWhere,
  unassignedUserThread,
} from '../../src/modules/chat/conversation-scope.js';
import { scopePredicate } from '../../src/modules/rbac/scope-sql.js';
import { withTenant } from '../../src/platform/db/index.js';

export function print(line: Record<string, unknown>): void {
  process.stdout.write('[S35-03] ' + JSON.stringify(line) + '\n');
}

/** The only thing printed about a failure: its message holds the statement's parameters. */
export function errorCode(error: unknown): string {
  const e = error as { cause?: { code?: unknown }; code?: unknown; name?: unknown } | undefined;
  return String(e?.cause?.code ?? e?.code ?? e?.name ?? 'UNKNOWN');
}

/** The statement of findConversationInScope, as drizzle renders it. */
export const isVisibilityStatement = (text: string): boolean =>
  text.startsWith('select ') &&
  text.includes('from "conversations" where ("conversations"."id" = $') &&
  text.includes('customer_global_ids');

/** Counts and times every visibility statement until restore(). A plain wrapper, not a spy: a spy
 * would keep the arguments of every query. */
export function timeVisibility() {
  const original = pg.Client.prototype.query;
  const send = original as unknown as (...args: unknown[]) => unknown;
  let n = 0;
  let sumMs = 0;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0];
    const text = typeof first === 'string' ? first : ((first as { text?: string })?.text ?? '');
    if (!isVisibilityStatement(text)) return send.apply(this, args);
    const start = performance.now();
    const result = send.apply(this, args);
    const then = (result as PromiseLike<unknown> | undefined)?.then;
    if (typeof then === 'function') {
      const done = () => {
        n++;
        sumMs += performance.now() - start;
      };
      void (result as PromiseLike<unknown>).then(done, done);
    }
    return result;
  } as never;
  return {
    snapshot: () => ({ n, sumMs }),
    restore: () => {
      pg.Client.prototype.query = original;
    },
  };
}

const blockedList = () => sql`${sql.param([...PLATFORM_BLOCKED_GLOBAL_IDS])}::text[]`;

/**
 * DIAGNOSTIC COPY, never for production: conversationScopeWhere with the hashed `IN (blocked
 * customers)` of conversationNotBlockedSql() rewritten as a correlated NOT EXISTS. Every condition
 * of the source is kept; conversation-visibility-cost.serial.test.ts proves the same visibility.
 */
export function candidateScopeWhere(access: ConversationAccess): SQL {
  const { userId, view, queue, branchFilter } = access;
  const viewWhere = scopePredicate(CONVERSATION_VIEW, { userId, scope: view, branchFilter });
  // The source's CONVERSATION_QUEUE (not exported) is CONVERSATION_BRANCH.
  const queueWhere = scopePredicate(CONVERSATION_BRANCH, { userId, scope: queue, branchFilter });
  const customerNotBlocked = sql`NOT EXISTS (SELECT 1 FROM customer_global_ids bg
    JOIN customers bk ON bk.tenant_id = bg.tenant_id AND bk.id = bg.customer_id
    WHERE bg.tenant_id = current_setting('app.tenant_id')::uuid
      AND bg.global_id = ANY(${blockedList()})
      AND bk.provisional
      AND NOT EXISTS (SELECT 1 FROM customer_global_ids o WHERE o.tenant_id = bg.tenant_id
        AND o.customer_id = bg.customer_id AND o.global_id <> ALL(${blockedList()}))
      AND NOT EXISTS (SELECT 1 FROM customer_identities p WHERE p.tenant_id = bg.tenant_id
        AND p.customer_id = bg.customer_id AND p.kind = 'phone')
      AND NOT EXISTS (SELECT 1 FROM customer_merges m WHERE m.tenant_id = bg.tenant_id
        AND m.kept_customer_id = bg.customer_id AND m.actor_kind = 'user')
      AND bg.customer_id = ${conversations.customerId})`;
  const notBlocked = sql`(${conversations.threadType} <> 'user' OR (
    ${customerNotBlocked}
    AND NOT EXISTS (SELECT 1 FROM channel_contacts bc WHERE bc.tenant_id = ${conversations.tenantId}
      AND bc.channel_account_id = ${conversations.channelAccountId} AND bc.kind = 'user'
      AND bc.external_id = ${conversations.threadId} AND ${contactBlockedSql('bc')})))`;
  return sql`((${viewWhere} OR (${queueWhere} AND ${unassignedUserThread}))
    AND ${notBlocked})`;
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Loops': number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
}
interface Explained {
  Plan: PlanNode;
  'Planning Time': number;
  'Execution Time': number;
}
export interface PlanSummary {
  planningMs: number;
  executionMs: number;
  sharedHit: number;
  sharedRead: number;
  /** "<Node Type>[:<Relation Name>]" → summed actual loops. */
  nodes: Record<string, number>;
}

const EXPLAIN_RUNS = 5;

function summaryOf({ Plan, ...times }: Explained): PlanSummary {
  const nodes: Record<string, number> = {};
  const walk = (node: PlanNode) => {
    const relation = node['Relation Name'];
    const key = relation === undefined ? node['Node Type'] : `${node['Node Type']}:${relation}`;
    nodes[key] = (nodes[key] ?? 0) + node['Actual Loops'];
    node.Plans?.forEach(walk);
  };
  walk(Plan);
  return {
    planningMs: times['Planning Time'],
    executionMs: times['Execution Time'],
    sharedHit: Plan['Shared Hit Blocks'],
    sharedRead: Plan['Shared Read Blocks'],
    nodes,
  };
}

/** EXPLAIN ANALYZE of the one-conversation read under three predicates: today's, the candidate and
 * the block rule alone. Per form: one warm-up, then the median run by planning + execution time. */
export async function explainVisibility(
  tenantId: string,
  access: ConversationAccess,
  conversationId: string,
): Promise<Record<'current' | 'candidate' | 'blockOnly', PlanSummary>> {
  const explain = async (where: SQL): Promise<PlanSummary> => {
    try {
      return await withTenant(tenantId, async (tx) => {
        const run = async (): Promise<PlanSummary> => {
          const { rows } = await tx.execute<{ 'QUERY PLAN': Explained[] }>(
            sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT ${conversations.id},
              ${conversations.branchId}, ${conversations.channelAccountId},
              ${conversations.customerId}, ${conversations.threadType}, ${conversations.status},
              ${conversations.lastMessageAt} FROM ${conversations}
              WHERE ${and(eq(conversations.id, conversationId), where)} LIMIT 1`,
          );
          return summaryOf(rows[0]!['QUERY PLAN'][0]!);
        };
        await run(); // warm-up
        const runs: PlanSummary[] = [];
        for (let i = 0; i < EXPLAIN_RUNS; i++) runs.push(await run());
        const total = (p: PlanSummary) => p.planningMs + p.executionMs;
        runs.sort((a, b) => total(a) - total(b));
        return runs[Math.floor(EXPLAIN_RUNS / 2)]!;
      });
    } catch (error) {
      // Never the driver's error: it carries the statement and its parameters.
      throw Object.assign(new Error('EXPLAIN_FAILED'), { code: errorCode(error) });
    }
  };
  return {
    current: await explain(conversationScopeWhere(access)),
    candidate: await explain(candidateScopeWhere(access)),
    blockOnly: await explain(conversationNotBlockedSql()),
  };
}

/** Planner statistics of the tables the predicate reads (read only: no ANALYZE is run). */
export async function tableStats(tenantId: string) {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      relname: string;
      n_live_tup: number;
      autoanalyzeAgeS: number | null;
      analyzeAgeS: number | null;
    }>(sql`SELECT relname::text AS relname, n_live_tup::int AS n_live_tup,
        EXTRACT(EPOCH FROM now() - last_autoanalyze)::float8 AS "autoanalyzeAgeS",
        EXTRACT(EPOCH FROM now() - last_analyze)::float8 AS "analyzeAgeS"
      FROM pg_stat_user_tables
      WHERE schemaname = 'public' AND relname IN ('conversations', 'customers',
        'customer_global_ids', 'customer_identities', 'customer_merges', 'customer_assignees',
        'channel_contacts')
      ORDER BY relname`);
    return rows;
  });
}
