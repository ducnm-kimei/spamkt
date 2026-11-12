// S3-18b; US-CUS-01; brainstorm §3.3; invariants 2, 3: pure helpers of the customer screens. The
// branch list only decides what the add dialog offers; the API checks the scope again on every write.
import type { Permission } from '@spamkt/shared';
import type { Me } from '../auth/use-me';

export type BranchOption = Me['branches'][number];

/** The branches of `me` where `permission` reaches (display only). `all`, `assigned` and `own` reach
 * every branch of `me.branches` (S3-10d: the server decides per record); a branch list reaches
 * exactly those branches; a missing or empty scope reaches none. */
export function editBranchOptions(
  me: Pick<Me, 'branches' | 'permissions'>,
  permission: Permission,
): BranchOption[] {
  const scope = me.permissions[permission];
  if (scope === undefined) return [];
  if (scope.all || scope.assigned || scope.own) return [...me.branches];
  return me.branches.filter((branch) => scope.branchIds.includes(branch.id));
}
