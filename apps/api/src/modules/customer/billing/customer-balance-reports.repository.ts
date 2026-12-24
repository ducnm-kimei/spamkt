// S32-08b (V1-V4): the grant balance over a period, per branch, computed from the ledger. Read only;
// runs in the caller's withTenant; RLS applies and every table is tenant-pinned.
import { vndFromText } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { type ScopeAccess, scopePredicate } from '../../rbac/scope-sql.js';

export interface CustomerBalanceBranchRow {
  readonly branchId: string;
  readonly branchName: string;
  readonly openingVnd: number;
  readonly issuedVnd: number;
  readonly spentVnd: number;
  readonly expiredVnd: number;
  readonly voidedVnd: number;
  readonly closingVnd: number;
}

export interface CustomerBalanceWindow {
  /** UTC bounds (ms) of the period: its start S and its exclusive end E. */
  readonly startMs: number;
  readonly endMs: number;
  /** The Vietnam day each bound belongs to; a grant whose last day is before it is expired. */
  readonly openingDay: string;
  readonly closingDay: string;
}

/**
 * Per branch over `access.scope` (report.view). At a moment T a grant made before T is voided (a
 * `grant_close` voided before T), else expired (last day before the day of T; the expiry job's rows
 * are not read), else remaining, each with face value less the credits of orders active at T. Flows
 * are the value at E less the value at S.
 *
 * A cancelled order still counts when it was cancelled at or after T. Its cancel time is
 * `updated_at`, because cancelling is the only UPDATE on customer_orders (see scopedDebtorsCte).
 *
 * spent belongs to the branch of the order, everything else to the branch of the grant.
 */
export async function customerBalanceByBranch(
  tx: Tx,
  access: ScopeAccess,
  input: CustomerBalanceWindow,
): Promise<CustomerBalanceBranchRow[]> {
  if (access.scope === undefined) return [];
  const start = sql`to_timestamp((${input.startMs}::double precision) / 1000)`;
  const end = sql`to_timestamp((${input.endMs}::double precision) / 1000)`;
  // `credits` is not scoped: a grant of one branch may be spent at another, and what is left of it
  // counts every spend.
  const { rows } = await tx.execute<Record<keyof CustomerBalanceBranchRow, string>>(sql`
    WITH credits AS (
      SELECT p.grant_id, o.branch_id, p.amount_vnd,
             (p.created_at < ${start} AND o.created_at < ${start}
               AND (o.status = 'active' OR o.updated_at >= ${start})) AS s0,
             (o.created_at < ${end} AND (o.status = 'active' OR o.updated_at >= ${end})) AS s1
        FROM customer_payments p
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = p.order_id
       WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
         AND p.kind = 'credit' AND p.grant_id IS NOT NULL
         AND p.created_at < ${end}
    ),
    used AS (
      SELECT grant_id,
             coalesce(sum(amount_vnd) FILTER (WHERE s0), 0) AS spent0,
             coalesce(sum(amount_vnd) FILTER (WHERE s1), 0) AS spent1
        FROM credits
       GROUP BY grant_id
    ),
    grants AS (
      SELECT g.branch_id, g.amount_vnd AS face,
             g.created_at < ${start} AS i0,
             coalesce(x.created_at < ${start}, false) AS v0,
             coalesce(x.created_at < ${end}, false) AS v1,
             coalesce(g.expires_on < ${input.openingDay}::date, false) AS x0,
             coalesce(g.expires_on < ${input.closingDay}::date, false) AS x1,
             g.amount_vnd - coalesce(u.spent0, 0) AS left0,
             g.amount_vnd - coalesce(u.spent1, 0) AS left1
        FROM customer_payments g
        LEFT JOIN used u ON u.grant_id = g.id
        LEFT JOIN customer_payments x
          ON x.tenant_id = current_setting('app.tenant_id')::uuid AND x.grant_id = g.id
         AND x.kind = 'grant_close' AND x.close_reason = 'voided'
       WHERE g.tenant_id = current_setting('app.tenant_id')::uuid
         AND g.kind = 'grant'
         AND g.created_at < ${end}
         AND ${scopePredicate({ branchId: sql`g.branch_id` }, access)}
    ),
    entries AS (
      SELECT branch_id,
             CASE WHEN i0 AND NOT v0 AND NOT x0 THEN left0 ELSE 0 END AS opening,
             CASE WHEN NOT i0 THEN face ELSE 0 END AS issued,
             0 AS spent,
             CASE WHEN NOT v1 AND x1 THEN left1 ELSE 0 END
               - CASE WHEN i0 AND NOT v0 AND x0 THEN left0 ELSE 0 END AS expired,
             CASE WHEN v1 THEN left1 ELSE 0 END
               - CASE WHEN i0 AND v0 THEN left0 ELSE 0 END AS voided,
             CASE WHEN NOT v1 AND NOT x1 THEN left1 ELSE 0 END AS closing
        FROM grants
      UNION ALL
      SELECT c.branch_id, 0, 0,
             CASE WHEN c.s1 THEN c.amount_vnd ELSE 0 END
               - CASE WHEN c.s0 THEN c.amount_vnd ELSE 0 END,
             0, 0, 0
        FROM credits c
       WHERE ${scopePredicate({ branchId: sql`c.branch_id` }, access)}
    )
    SELECT e.branch_id::text AS "branchId", b.name AS "branchName",
           sum(e.opening)::text AS "openingVnd", sum(e.issued)::text AS "issuedVnd",
           sum(e.spent)::text AS "spentVnd", sum(e.expired)::text AS "expiredVnd",
           sum(e.voided)::text AS "voidedVnd", sum(e.closing)::text AS "closingVnd"
      FROM entries e
      JOIN branches b
        ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = e.branch_id
     GROUP BY e.branch_id, b.name
    HAVING sum(e.opening) <> 0 OR sum(e.issued) <> 0 OR sum(e.spent) <> 0
        OR sum(e.expired) <> 0 OR sum(e.voided) <> 0 OR sum(e.closing) <> 0
     ORDER BY b.name, e.branch_id`);
  return rows.map((row) => ({
    branchId: row.branchId,
    branchName: row.branchName,
    openingVnd: vndFromText(row.openingVnd),
    issuedVnd: vndFromText(row.issuedVnd),
    spentVnd: vndFromText(row.spentVnd),
    expiredVnd: vndFromText(row.expiredVnd),
    voidedVnd: vndFromText(row.voidedVnd),
    closingVnd: vndFromText(row.closingVnd),
  }));
}
