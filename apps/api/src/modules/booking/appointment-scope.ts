import { sql, type SQL } from 'drizzle-orm';
import type { Scope } from '@spamkt/shared';

export const APPOINTMENT_RESOURCE = Object.freeze({
  branchId: sql`a.branch_id`,
  assignedTo: (userId: string) =>
    sql`EXISTS (SELECT 1 FROM customer_assignees ca WHERE ca.tenant_id = a.tenant_id AND ca.user_id = ${userId}::uuid AND ca.customer_id = COALESCE((SELECT c.merged_into_id FROM customers c WHERE c.tenant_id = a.tenant_id AND c.id = a.customer_id), a.customer_id))`,
  ownedBy: sql`a.performer_user_id`,
});

export function appointmentScopeWhere(input: { userId: string; scope: Scope }): SQL {
  const { userId, scope } = input;
  if (scope.all) return sql`true`;
  const parts: SQL[] = [];
  if (scope.branchIds.length)
    parts.push(sql`a.branch_id = ANY(${sql.param(scope.branchIds)}::uuid[])`);
  if (scope.assigned) parts.push(APPOINTMENT_RESOURCE.assignedTo(userId));
  if (scope.own) parts.push(sql`a.performer_user_id = ${userId}::uuid`);
  return parts.length ? sql`(${sql.join(parts, sql` OR `)})` : sql`false`;
}
