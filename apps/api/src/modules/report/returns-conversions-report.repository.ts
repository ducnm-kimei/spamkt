// S33-06b; CLAUDE.md invariants 1, 2: returns and session conversions of a period, per branch. Read
// only; runs in the caller's withTenant; RLS applies and every table is tenant-pinned.
import { vndFromText } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { type ScopeAccess, scopePredicate } from '../rbac/scope-sql.js';

export interface ReturnsConversionsBranchRow {
  readonly branchId: string;
  readonly branchName: string;
  readonly restockedQuantity: number;
  readonly discardedQuantity: number;
  readonly serviceQuantity: number;
  readonly returnValueVnd: number;
  readonly convertedSessions: number;
  readonly conversionValueVnd: number;
  readonly reversedSessions: number;
  readonly reversedValueVnd: number;
}

/**
 * Per branch over `access.scope` (report.view), for events created in [startMs, endMs). A return
 * belongs to its own branch; a conversion and its reversal to the branch of the conversion's grant,
 * or, when it granted nothing, of the latest order that sold the package by the time of the
 * conversion, whatever its status now. Never the package's own branch: it may be empty and can be
 * changed later, which would drop the row or move a past period to another branch.
 */
export async function returnsConversionsByBranch(
  tx: Tx,
  access: ScopeAccess,
  input: { readonly startMs: number; readonly endMs: number },
): Promise<ReturnsConversionsBranchRow[]> {
  if (access.scope === undefined) return [];
  const start = sql`to_timestamp((${input.startMs}::double precision) / 1000)`;
  const end = sql`to_timestamp((${input.endMs}::double precision) / 1000)`;
  const inPeriod = (at: SQL) => sql`${at} >= ${start} AND ${at} < ${end}`;
  const usageBranch = sql`coalesce(g.branch_id, seller.branch_id)`;
  // `usage` is the original conversion, for its reversal too: both land on the same branch.
  const sellerOf = (usage: SQL) => sql`LEFT JOIN LATERAL (
          SELECT co.branch_id
            FROM customer_order_items ci
            JOIN customer_orders co
              ON co.tenant_id = current_setting('app.tenant_id')::uuid AND co.id = ci.order_id
           WHERE ci.tenant_id = current_setting('app.tenant_id')::uuid
             AND ci.customer_package_id = ${usage}.package_id
             AND co.created_at <= ${usage}.created_at
           ORDER BY co.created_at DESC, co.id DESC
           LIMIT 1) seller ON true`;
  const { rows } = await tx.execute<Record<keyof ReturnsConversionsBranchRow, string>>(sql`
    WITH entries AS (
      SELECT r.branch_id,
             CASE WHEN r.handling = 'restock' THEN r.quantity ELSE 0 END AS restocked,
             CASE WHEN r.handling = 'discard' THEN r.quantity ELSE 0 END AS discarded,
             CASE WHEN i.kind = 'service' THEN r.quantity ELSE 0 END AS service,
             r.value_vnd AS return_value,
             0 AS converted, 0::bigint AS conversion_value,
             0 AS reversed, 0::bigint AS reversed_value
        FROM customer_order_returns r
        JOIN customer_order_items i
          ON i.tenant_id = current_setting('app.tenant_id')::uuid AND i.id = r.order_item_id
       WHERE r.tenant_id = current_setting('app.tenant_id')::uuid
         AND ${inPeriod(sql`r.created_at`)}
         AND ${scopePredicate({ branchId: sql`r.branch_id` }, access)}
      UNION ALL
      SELECT ${usageBranch}, 0, 0, 0, 0,
             u.sessions, coalesce(g.amount_vnd, 0), 0, 0
        FROM customer_package_usages u
        LEFT JOIN customer_payments g
          ON g.tenant_id = current_setting('app.tenant_id')::uuid AND g.id = u.grant_id
        ${sellerOf(sql`u`)}
       WHERE u.tenant_id = current_setting('app.tenant_id')::uuid
         AND u.kind = 'conversion'
         AND ${inPeriod(sql`u.created_at`)}
         AND ${scopePredicate({ branchId: usageBranch }, access)}
      UNION ALL
      SELECT ${usageBranch}, 0, 0, 0, 0,
             0, 0, u.sessions, coalesce(g.amount_vnd, 0)
        FROM customer_package_usages u
        JOIN customer_package_usages o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = u.reverses_usage_id
        LEFT JOIN customer_payments g
          ON g.tenant_id = current_setting('app.tenant_id')::uuid AND g.id = o.grant_id
        ${sellerOf(sql`o`)}
       WHERE u.tenant_id = current_setting('app.tenant_id')::uuid
         AND u.kind = 'conversion_reversal'
         AND ${inPeriod(sql`u.created_at`)}
         AND ${scopePredicate({ branchId: usageBranch }, access)}
    )
    SELECT e.branch_id::text AS "branchId", b.name AS "branchName",
           sum(e.restocked)::text AS "restockedQuantity",
           sum(e.discarded)::text AS "discardedQuantity",
           sum(e.service)::text AS "serviceQuantity",
           sum(e.return_value)::text AS "returnValueVnd",
           sum(e.converted)::text AS "convertedSessions",
           sum(e.conversion_value)::text AS "conversionValueVnd",
           sum(e.reversed)::text AS "reversedSessions",
           sum(e.reversed_value)::text AS "reversedValueVnd"
      FROM entries e
      JOIN branches b
        ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = e.branch_id
     GROUP BY e.branch_id, b.name
     ORDER BY b.name, e.branch_id`);
  return rows.map((row) => ({
    branchId: row.branchId,
    branchName: row.branchName,
    restockedQuantity: Number(row.restockedQuantity),
    discardedQuantity: Number(row.discardedQuantity),
    serviceQuantity: Number(row.serviceQuantity),
    returnValueVnd: vndFromText(row.returnValueVnd),
    convertedSessions: Number(row.convertedSessions),
    conversionValueVnd: vndFromText(row.conversionValueVnd),
    reversedSessions: Number(row.reversedSessions),
    reversedValueVnd: vndFromText(row.reversedValueVnd),
  }));
}
