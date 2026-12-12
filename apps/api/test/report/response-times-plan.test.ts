// S15-26a; invariants 1, 2: the response time report's plan must not depend on the planner's
// statistics. The account set of a branch scope, a UI branch filter or an own scope is an
// uncorrelated InitPlan (evaluated once), never a per-row SubPlan (plain or hashed): a plain
// SubPlan rescanned per event made the sprint gate's branch p95 7 s. The events are joined to their
// conversation, and responseTimeReport runs inside withoutNestedLoops: without statistics the
// planner picked a nested loop rescanning the tenant's conversations per event. EXPLAIN only.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches } from '../../src/db/schema/index.js';
import { type ScopeAccess, verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import {
  buildResponseTimeReportQuery,
  withoutNestedLoops,
} from '../../src/modules/report/response-times.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

class Sentinel extends Error {}

type PlanNode = Record<string, unknown>;
function nodesOf(plan: unknown): PlanNode[] {
  if (Array.isArray(plan)) return plan.flatMap(nodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as PlanNode;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}

async function planOf(tx: Tx, query: SQL) {
  const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`);
  const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter((n) => typeof n['Node Type'] === 'string');
  return {
    /** Subplan names run once per statement (CTEs excluded). */
    initPlans: nodes.flatMap((n) =>
      n['Parent Relationship'] === 'InitPlan' && !String(n['Subplan Name']).startsWith('CTE ')
        ? [String(n['Subplan Name'])]
        : [],
    ),
    /** Per-row subplans (`SubPlan N`, `hashed SubPlan N`). */
    perRow: nodes.flatMap((n) =>
      n['Parent Relationship'] === 'SubPlan' ? [String(n['Subplan Name'])] : [],
    ),
    nestedLoops: nodes.filter((n) => n['Node Type'] === 'Nested Loop').length,
  };
}

async function nestloop(tx: Tx): Promise<string> {
  const { rows } = await tx.execute<{ value: string }>(
    sql`SELECT current_setting('enable_nestloop') AS "value"`,
  );
  return rows[0]!.value;
}

describe('response time report plan', () => {
  it('evaluates the scope account set once (InitPlan) and never plans a nested loop', async () => {
    const tenantId = await createTestTenant(`Response plan ${uuidv7()}`);
    const [userId, q1, q2] = [uuidv7(), uuidv7(), uuidv7()];
    const range = { start: '2026-01-01T00:00:00.000Z', end: '2026-01-31T00:00:00.000Z' };
    const accesses: Record<string, ScopeAccess> = {
      all: {
        userId,
        scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
      },
      branch: {
        userId,
        scope: verifiedScope({ all: false, branchIds: [q1, q2], assigned: false, own: false }),
      },
      filtered: {
        userId,
        scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
        branchFilter: [q1],
      },
      own: {
        userId,
        scope: verifiedScope({ all: false, branchIds: [q1], assigned: false, own: true }),
        branchFilter: [q1],
      },
    };
    await withTenant(tenantId, async (tx) => {
      await tx.insert(branches).values([
        { id: q1, tenantId, name: 'Q1' },
        { id: q2, tenantId, name: 'Q2' },
      ]);
      // A fresh fixture has no statistics: the case where the planner chose the nested loop.
      for (const [name, access] of Object.entries(accesses)) {
        const plan = await withoutNestedLoops(tx, () =>
          planOf(tx, buildResponseTimeReportQuery(access, range, 15)),
        );
        // A scoped report has its account set, as an InitPlan.
        if (name !== 'all') expect(plan.initPlans, name).not.toEqual([]);
        expect(plan.perRow, name).toEqual([]);
        expect(plan.nestedLoops, name).toBe(0);
      }
      // What the helper prevents: without it, hash and merge joins off leave the nested loop.
      await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
      await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
      for (const [name, access] of Object.entries(accesses)) {
        const plan = await planOf(tx, buildResponseTimeReportQuery(access, range, 15));
        expect(plan.nestedLoops, name).toBeGreaterThan(0);
      }
    });
  });

  it('withoutNestedLoops restores enable_nestloop after fn resolves and after fn throws', async () => {
    const tenantId = await createTestTenant(`Response nestloop ${uuidv7()}`);
    await withTenant(tenantId, async (tx) => {
      for (const previous of ['on', 'off']) {
        await tx.execute(sql`SELECT set_config('enable_nestloop', ${previous}, true)`);
        const inside = await withoutNestedLoops(tx, () => nestloop(tx));
        expect(inside).toBe('off');
        expect(await nestloop(tx)).toBe(previous);
        await expect(
          withoutNestedLoops(tx, async () => {
            throw new Sentinel();
          }),
        ).rejects.toBeInstanceOf(Sentinel);
        expect(await nestloop(tx)).toBe(previous);
      }
    });
    // fn aborts the transaction: the failing restore never masks fn's own error.
    const outcome = await withTenant(tenantId, (tx) =>
      withoutNestedLoops(tx, async () => {
        await tx.execute(sql`SELECT 1 / 0`).catch(() => undefined);
        throw new Sentinel();
      }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Sentinel);
  });
});
