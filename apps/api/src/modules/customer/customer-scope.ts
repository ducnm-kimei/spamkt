// S3-10a; permissions.md §1, §4, §5, §8; brainstorm §3 items 1-2; invariant 2.
// Runs inside the caller's withTenant. This is the sole customer scope definition.
import { type EffectivePermissions, type Scope, scopeOf } from '@spamkt/shared';
import { isNull, sql } from 'drizzle-orm';
import { customers } from '../../db/schema/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { type ScopedResource, scopePredicate, verifiedScope } from '../rbac/scope-sql.js';

export const CUSTOMER_RESOURCE: ScopedResource = {
  branchId: customers.primaryBranchId,
  assignedTo: (userId) => sql`EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = ${customers.tenantId} AND a.customer_id = ${customers.id}
      AND a.user_id = ${userId})`,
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
export const customerScopeWhere = (access: CustomerAccess) =>
  scopePredicate(CUSTOMER_RESOURCE, {
    userId: access.userId,
    scope: access.view,
    branchFilter: access.branchFilter,
  });
export const phoneFullOf = (access: CustomerAccess) =>
  scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope: access.phone });
export const notMerged = isNull(customers.mergedIntoId);
