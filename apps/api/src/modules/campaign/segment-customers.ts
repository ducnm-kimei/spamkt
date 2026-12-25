// S18-06c; CLAUDE.md invariants 1, 2. A segment filter that lists customer ids may only name
// customers the writer can see: each id must exist in the tenant, be non-merged and sit inside the
// writer's customer.view scope. Any miss is the scoped 404, never a per-id answer (no id probing).
import {
  type EffectivePermissions,
  scopeOf,
  type SegmentFilter,
  segmentFilterCustomerIds,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { customers } from '../../db/schema/index.js';
import { customerBlockedSql } from '../channel/blocked-contacts.js';
import { customerAccessOf, customerScopeWhere, notMerged } from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';

export async function requireListedCustomersVisible(
  tx: Tx,
  p: EffectivePermissions,
  userId: string,
  filter: SegmentFilter,
): Promise<void> {
  const ids = segmentFilterCustomerIds(filter);
  if (ids.length === 0) return;
  if (scopeOf(p, 'customer.view') === undefined) throw scopedNotFound();
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM (SELECT DISTINCT u.id FROM unnest(${sql.param(ids)}::uuid[]) AS u(id)) AS s
    JOIN customers ON customers.id = s.id
    WHERE ${notMerged} AND (${customerScopeWhere(customerAccessOf(p, userId))}
      OR ${customerBlockedSql(customers.id)})`);
  if (rows[0]?.n !== ids.length) throw scopedNotFound();
}
