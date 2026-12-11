// S3-11f; US-CUS-06; brainstorm §4.11; Q-07; CLAUDE.md invariants 1, 2, 5, 7. Runs inside the
// caller's withTenant (spa_app, RLS). A pair is a recorded claim of one customer whose blind index
// matches a phone identity held by another; both unmerged and BOTH within customerScopeWhere (one
// EXISTS per side, so the sole customer scope applies). Never a Zalo uid. The blind index stays in
// SQL: no row returned here carries it.
import { CUSTOMER_DUPLICATES_MAX } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import * as scope from './customer-scope.js';

export type DuplicateSideRow = {
  id: string;
  fullName: string | null;
  displayName: string | null;
  /** Earliest phone identity, E.164: the service masks it. */
  phone: string | null;
  phoneFull: boolean;
  /** null when the customer has no primary branch (S15-06, ADR 0003 M19). */
  primaryBranch: { id: string; name: string } | null;
  version: number;
};
export type DuplicatePairRow = [DuplicateSideRow, DuplicateSideRow];

const visible = (access: scope.CustomerAccess, id: SQL) =>
  sql`EXISTS (SELECT 1 FROM customers WHERE customers.id = ${id} AND ${scope.notMerged}
    AND ${scope.customerScopeWhere(access)})`;

/** The newest pairs first (at most CUSTOMER_DUPLICATES_MAX), each [claimer, holder] of its newest
 * claim; `customerId` (validated by the caller) keeps the pairs it is either side of. */
export async function listDuplicatePairs(
  tx: Tx,
  access: scope.CustomerAccess,
  customerId?: string,
): Promise<DuplicatePairRow[]> {
  const { rows: found } = await tx.execute<{ a: string; b: string }>(sql`SELECT d.a, d.b FROM (
      SELECT DISTINCT ON (least(p.customer_id, i.customer_id), greatest(p.customer_id, i.customer_id))
        p.customer_id AS a, i.customer_id AS b, p.created_at AS at
      FROM customer_phone_claims p
        JOIN customer_identities i ON i.tenant_id = p.tenant_id AND i.kind = 'phone'
          AND i.value_bidx = p.value_bidx
      WHERE p.tenant_id = current_setting('app.tenant_id')::uuid AND p.customer_id <> i.customer_id
        AND ${visible(access, sql`p.customer_id`)} AND ${visible(access, sql`i.customer_id`)}
        ${customerId === undefined ? sql`` : sql`AND ${customerId}::uuid IN (p.customer_id, i.customer_id)`}
      ORDER BY least(p.customer_id, i.customer_id), greatest(p.customer_id, i.customer_id),
        p.created_at DESC) d
    ORDER BY d.at DESC, d.a, d.b LIMIT ${CUSTOMER_DUPLICATES_MAX}`);
  if (found.length === 0) return [];
  const ids = sql.param([...new Set(found.flatMap((r) => [r.a, r.b]))]);
  const { rows: sides } = await tx.execute<DuplicateSideRow>(sql`SELECT customers.id,
      customers.full_name AS "fullName", customers.display_name AS "displayName",
      (SELECT i.value FROM customer_identities i WHERE i.tenant_id = customers.tenant_id
        AND i.customer_id = customers.id AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) AS phone,
      ${scope.phoneFullOf(access)} AS "phoneFull",
      CASE WHEN b.id IS NULL THEN NULL
        ELSE json_build_object('id', b.id, 'name', b.name) END AS "primaryBranch", customers.version
    FROM customers LEFT JOIN branches b ON b.tenant_id = customers.tenant_id AND b.id = customers.primary_branch_id
    WHERE customers.id = ANY(${ids}::uuid[]) AND ${scope.notMerged} AND ${scope.customerScopeWhere(access)}`);
  const byId = new Map(sides.map((s) => [s.id, s]));
  // A side merged or out of scope between the two reads (READ COMMITTED) drops its pair.
  return found.flatMap(({ a, b }) => {
    const [left, right] = [byId.get(a), byId.get(b)];
    return left === undefined || right === undefined ? [] : [[left, right] as DuplicatePairRow];
  });
}
