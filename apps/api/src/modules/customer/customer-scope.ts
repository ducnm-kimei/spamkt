// S3-10a, S15-06b; permissions.md §1, §4, §5, §8; ADR 0003 M6/M7; invariant 2.
// Runs inside the caller's withTenant. This is the sole customer scope definition.
// Scope `branch` and the UI branch filter use branch MEMBERSHIP (M6), never the customer's own
// branch column.
import { type EffectivePermissions, type Scope, scopeOf } from '@spamkt/shared';
import { isNull, type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import { customers } from '../../db/schema/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { customerNotBlockedSql } from '../channel/blocked-contacts.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { type ScopedResource, scopePredicate, verifiedScope } from '../rbac/scope-sql.js';

/**
 * ADR 0003 M6: the customer `customerId` belongs to one of `branchIds` (bound parameters) iff
 * (a) an appointment of any status at one of them is on the customer or on a profile merged into
 * it (one hop: applyMerge flattens merge chains), or (b) a 1-1 conversation of the customer is on
 * a Zalo account listed for one of them (channel_account_branches; group threads never count).
 * Read on every query, no cache: removing an account link applies to the next query. The
 * subqueries are not correlated, so each runs once (hashed SubPlan) whatever the page size. The
 * account list is an InitPlan array so the planner cannot make channel_account_branches the inner
 * side of a nested loop when statistics are stale (S11-10). The explicit tenant condition only
 * keeps them on the tenant's indexes; RLS still applies.
 */
export function customerInBranches(customerId: SQLWrapper, branchIds: readonly string[]): SQL {
  if (branchIds.length === 0) return sql`false`;
  const ids = sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`((${customerId}) IN (
    SELECT ap.customer_id FROM appointments ap
     WHERE ap.tenant_id = current_setting('app.tenant_id')::uuid AND ap.branch_id IN (${ids})
    UNION
    SELECT m.merged_into_id FROM customers m
     WHERE m.tenant_id = current_setting('app.tenant_id')::uuid AND m.merged_into_id IS NOT NULL
       AND m.id = ANY (ARRAY(SELECT ap2.customer_id FROM appointments ap2
         WHERE ap2.tenant_id = current_setting('app.tenant_id')::uuid AND ap2.branch_id IN (${ids})))
    UNION
    SELECT cv.customer_id FROM conversations cv
     WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid AND cv.thread_type = 'user'
       AND cv.channel_account_id = ANY (ARRAY(SELECT cab.channel_account_id
         FROM channel_account_branches cab
         WHERE cab.tenant_id = current_setting('app.tenant_id')::uuid AND cab.branch_id IN (${ids})))
  )) IS TRUE`;
}

export const CUSTOMER_RESOURCE: ScopedResource = {
  branchIn: (ids) => customerInBranches(customers.id, ids),
  // `= ANY(ARRAY(subquery))`: the user's assignee rows are read first (an uncorrelated InitPlan),
  // then customers by primary key. EXISTS lets the planner walk customers by recency and probe
  // per row (seconds on 100k customers, S3-10 perf gate).
  assignedTo: (userId) => sql`${customers.id} = ANY (ARRAY(SELECT a.customer_id
    FROM customer_assignees a
    WHERE a.tenant_id = current_setting('app.tenant_id')::uuid AND a.user_id = ${userId}))`,
};
export interface CustomerAccess {
  readonly userId: string;
  readonly view: Scope;
  readonly phone: Scope | undefined;
  readonly branchFilter?: readonly string[] | undefined;
}
export function customerAccessOf(
  effective: EffectivePermissions,
  userId: string,
  branchFilter?: readonly string[],
): CustomerAccess {
  const view = scopeOf(effective, 'customer.view');
  if (view === undefined) throw new AppException(403, PERMISSION_DENIED);
  const phone = scopeOf(effective, 'customer.phone.full');
  return {
    userId,
    view: verifiedScope(view),
    phone: phone === undefined ? undefined : verifiedScope(phone),
    branchFilter,
  };
}
/** Zalo's own accounts and pages stored before they were blocked are nobody's customers. */
export const customerScopeWhere = (access: CustomerAccess) =>
  sql`(${scopePredicate(CUSTOMER_RESOURCE, {
    userId: access.userId,
    scope: access.view,
    branchFilter: access.branchFilter,
  })} AND ${customerNotBlockedSql(customers.id)})`;
export const phoneFullOf = (access: CustomerAccess) =>
  scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope: access.phone });
export const notMerged = isNull(customers.mergedIntoId);

/**
 * ADR 0003 M7: the customers `appointment.create` (`create`, verified) lets the caller book at
 * `branchId`. `all`, or `branch` covering the appointment's branch, reaches every customer the
 * caller sees through `customer.view` (checked separately with customerScopeWhere); `assigned`
 * only the customers assigned to the caller. Never the customer's own branch membership: a
 * customer without history at the branch can be booked there. undefined (no customer reached,
 * e.g. `own` only, a part customers cannot express): the caller answers the scoped 404.
 */
export function appointmentCreateCustomerScope(create: Scope, branchId: string): Scope | undefined {
  if (create.all || create.branchIds.includes(branchId.toLowerCase()))
    return verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
  if (create.assigned)
    return verifiedScope({ all: false, branchIds: [], assigned: true, own: false });
  return undefined;
}
