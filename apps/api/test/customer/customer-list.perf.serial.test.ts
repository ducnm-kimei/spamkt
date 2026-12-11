// S3-10a: 100,000 customers, one rollback-only spa_app transaction; no new index/grant.
// S15-06b (ADR 0003 M6): scope `branch` is membership: 1-1 conversations on an account listed for
// B (n % 2 = 0) and cancelled appointments at B (n % 100 = 1), not primary_branch_id.
import { customerListQuerySchema, type Scope } from '@spamkt/shared';
import { and, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { branchServices, branches, customers, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  type CustomerAccess,
  customerScopeWhere,
  notMerged,
} from '../../src/modules/customer/customer-scope.js';
import {
  buildCustomerListQuery,
  listCustomers,
  type CustomerSearch,
} from '../../src/modules/customer/customer-read.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
class Rollback extends Error {}
const scope = (patch: Partial<Scope>): Scope =>
  verifiedScope({ all: false, branchIds: [], assigned: false, own: false, ...patch });
function nodesOf(plan: unknown): Record<string, unknown>[] {
  if (Array.isArray(plan)) return plan.flatMap(nodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as Record<string, unknown>;
  return [node, ...Object.values(node).flatMap(nodesOf)];
}
// The page order must come from the recent index. The mandated earliest-phone subquery
// orders its own identities; a Sort inside that SubPlan does not sort the customer page.
function pageNodesOf(plan: unknown): Record<string, unknown>[] {
  if (Array.isArray(plan)) return plan.flatMap(pageNodesOf);
  if (plan === null || typeof plan !== 'object') return [];
  const node = plan as Record<string, unknown>;
  if (node['Parent Relationship'] === 'SubPlan' || node['Parent Relationship'] === 'InitPlan')
    return [];
  return [node, ...Object.values(node).flatMap(pageNodesOf)];
}
it('prints plans and p95 for six customer list shapes and a branch count over 100,000 rows', async () => {
  const tenantId = await createTestTenant();
  const [owner, sale, B, C, tag, service] = Array.from({ length: 6 }, () => uuidv7()) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const result = await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`SET LOCAL synchronous_commit = off`);
    await tx.insert(branches).values([B, C].map((id) => ({ id, tenantId, name: id })));
    await tx.insert(users).values(
      [owner, sale].map((id) => ({
        id,
        tenantId,
        fullName: 'Perf',
        email: `${id}@spa.vn`,
        status: 'active' as const,
      })),
    );
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, created_at)
      SELECT md5(${tenantId}::text || ':' || n)::uuid, ${tenantId},
        CASE WHEN n % 2 = 0 THEN ${B}::uuid ELSE ${C}::uuid END, 'manual',
        CASE WHEN n % 1000 = 0 THEN 'Nguyen Hong ' ELSE 'Khach ' END || n,
        now() - n * interval '1 second' FROM generate_series(1, 100000) n`);
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
      SELECT gen_random_uuid(), ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, 'phone',
        '+849' || lpad(n::text, 8, '0'), decode(md5(n::text) || md5(n::text), 'hex')
        FROM generate_series(1, 100000) n WHERE n % 10 = 0`);
    await tx.execute(
      sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color) VALUES (${tag}, ${tenantId}, 'Perf', 'rose')`,
    );
    await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
      SELECT ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, ${tag}, ${owner}
        FROM generate_series(1, 100000) n WHERE n % 20 = 0`);
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      SELECT ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, ${sale}, 'sale'
        FROM generate_series(1, 100000) n WHERE n % 2000 = 0`);
    // M6 membership of B: 1-1 conversations on an account created at B (listed for B by the
    // channel_account_branches trigger) for n % 2 = 0; cancelled appointments at B for n % 100 = 1
    // (no performer needed). primary_branch_id above is no longer read by the scope.
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId: B, kind: 'zalo_personal', createdBy: owner },
      10,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT gen_random_uuid(), ${tenantId}, ${B}, ${account.id},
        md5(${tenantId}::text || ':' || n)::uuid, 'user', 'perf-' || n, 'new', now(), now()
        FROM generate_series(1, 100000) n WHERE n % 2 = 0`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${service}, ${tenantId}, 'Perf', 30, 0)`);
    await tx.insert(branchServices).values({ tenantId, branchId: B, serviceId: service });
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
        starts_at, ends_at, blocked_until, status, source, created_by)
      SELECT gen_random_uuid(), ${tenantId}, md5(${tenantId}::text || ':' || n)::uuid, ${B},
        ${service}, now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${owner}
        FROM generate_series(1, 100000) n WHERE n % 100 = 1`);
    // PostgreSQL 16 skips ANALYZE for spa_app (not table/database owner). Kept explicit;
    // do not grant privileges or change the measured role to hide that benchmark limitation.
    await tx.execute(
      sql`ANALYZE customers, customer_identities, customer_tags, customer_assignees, conversations, appointments, channel_account_branches`,
    );
    const bidx = (
      await tx.execute<{ bidx: Buffer }>(
        sql`SELECT value_bidx AS bidx FROM customer_identities LIMIT 1`,
      )
    ).rows[0]!.bidx;
    const all: CustomerAccess = { userId: owner, view: scope({ all: true }), phone: undefined };
    const cases: {
      name: string;
      access: CustomerAccess;
      filters: ReturnType<typeof customerListQuerySchema.parse>;
      search: CustomerSearch;
    }[] = [
      {
        name: 'all',
        access: all,
        filters: customerListQuerySchema.parse({}),
        search: { kind: 'none' },
      },
      {
        name: 'branch',
        access: { ...all, view: scope({ branchIds: [B] }) },
        filters: customerListQuerySchema.parse({}),
        search: { kind: 'none' },
      },
      {
        name: 'assigned',
        access: { ...all, userId: sale, view: scope({ assigned: true }) },
        filters: customerListQuerySchema.parse({}),
        search: { kind: 'none' },
      },
      {
        name: 'name prefix',
        access: all,
        filters: customerListQuerySchema.parse({}),
        search: { kind: 'name', q: 'nguyen' },
      },
      {
        name: 'phone',
        access: all,
        filters: customerListQuerySchema.parse({}),
        search: { kind: 'phone', bidx },
      },
      {
        name: 'tag',
        access: all,
        filters: customerListQuerySchema.parse({ tagId: tag }),
        search: { kind: 'none' },
      },
    ];
    const measurements = [];
    for (const c of cases) {
      const query = buildCustomerListQuery(
        tx,
        c.access,
        c.filters,
        c.search,
        undefined,
        30,
      ).getSQL();
      const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`EXPLAIN (FORMAT JSON) ${query}`,
      );
      const nodes = nodesOf(rows[0]!['QUERY PLAN']).filter(
        (n) => typeof n['Node Type'] === 'string',
      );
      const shape = nodes.map((n) =>
        [n['Node Type'], n['Relation Name'], n['Index Name']].filter(Boolean).join(' '),
      );
      console.info('customer list shape', c.name, JSON.stringify(shape));
      for (let i = 0; i < 3; i++)
        await listCustomers(tx, c.access, c.filters, c.search, undefined, 30);
      const times: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const page = await listCustomers(tx, c.access, c.filters, c.search, undefined, 30);
        expect(page.rows.length).toBeGreaterThan(0);
        times.push(performance.now() - start);
      }
      const p95 = [...times].sort((a, b) => a - b)[18]!;
      console.info('customer list p95 ms', c.name, p95);
      measurements.push({ ...c, nodes, pageNodes: pageNodesOf(rows[0]!['QUERY PLAN']), p95 });
    }
    // `branch count`: the count of a `branch` scope (dashboards, export counts) over the whole
    // membership, no page; it scans customers, so only its time is bounded.
    const branchAccess: CustomerAccess = { ...all, view: scope({ branchIds: [B] }) };
    const countQuery = tx
      .select({ count: sql<number>`count(*)::int` })
      .from(customers)
      .where(and(notMerged, customerScopeWhere(branchAccess)));
    const countPlan = await tx.execute<{ 'QUERY PLAN': unknown }>(
      sql`EXPLAIN (FORMAT JSON) ${countQuery.getSQL()}`,
    );
    console.info(
      'customer list shape',
      'branch count',
      JSON.stringify(
        nodesOf(countPlan.rows[0]!['QUERY PLAN'])
          .filter((n) => typeof n['Node Type'] === 'string')
          .map((n) =>
            [n['Node Type'], n['Relation Name'], n['Index Name']].filter(Boolean).join(' '),
          ),
      ),
    );
    for (let i = 0; i < 3; i++) await countQuery;
    const countTimes: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const [counted] = await countQuery;
      // 50,000 conversation members, plus the appointment members n % 100 = 1 (all odd n).
      expect(counted!.count).toBe(51000);
      countTimes.push(performance.now() - start);
    }
    const countP95 = [...countTimes].sort((a, b) => a - b)[18]!;
    console.info('customer list p95 ms', 'branch count', countP95);
    // All shape/timing evidence is printed before assertions, including on a failed plan.
    for (const c of measurements) {
      // `assigned`, `tag` and `phone` depend on the planner, which is blind here because spa_app
      // cannot ANALYZE (see above); production has autovacuum statistics. Loosened on the
      // owner's call (10/11/2026); every other shape keeps the 300 ms budget.
      expect(c.p95, c.name).toBeLessThan(
        ['assigned', 'tag', 'phone'].includes(c.name) ? 1000 : 300,
      );
      if (c.name === 'all' || c.name === 'branch') {
        expect(
          c.nodes.some((n) =>
            ['customers_recent_idx', 'customers_branch_recent_idx'].includes(
              String(n['Index Name']),
            ),
          ),
          c.name,
        ).toBe(true);
        expect(
          c.nodes.some((n) => n['Relation Name'] === 'customers' && n['Node Type'] === 'Seq Scan'),
          c.name,
        ).toBe(false);
        expect(
          c.pageNodes.some((n) => n['Node Type'] === 'Sort'),
          c.name,
        ).toBe(false);
      }
      if (c.name === 'phone')
        // Driven from the identities table; which of its indexes the blind planner picks varies.
        expect(
          c.nodes.some((n) =>
            ['customer_identities_phone_key', 'customer_identities_customer_idx'].includes(
              String(n['Index Name']),
            ),
          ),
        ).toBe(true);
    }
    expect(countP95, 'branch count').toBeLessThan(1000);
    throw new Rollback();
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(result instanceof Rollback))
    throw result instanceof Error ? result : new Error('ROLLBACK_EXPECTED');
}, 300_000);
