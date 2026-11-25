// Segments: pure helpers. Display only; the API scopes the list and checks every write.
import type { components } from '@/lib/api/schema';
import type { Me } from '@/lib/auth/use-me';

export type Segment = components['schemas']['SegmentDto'];
export type SegmentStatus = Segment['status'];

type Actor = Pick<Me, 'permissions' | 'branches'>;

/** Where the user may create segments: the whole spa and/or these branches. */
export function segmentScopes(me: Actor): { tenantWide: boolean; branches: Me['branches'] } {
  const scope = me.permissions['campaign.create'];
  if (scope === undefined) return { tenantWide: false, branches: [] };
  if (scope.all) return { tenantWide: true, branches: me.branches };
  return {
    tenantWide: false,
    branches: me.branches.filter((branch) => scope.branchIds.includes(branch.id)),
  };
}

export function canEditSegment(segment: Pick<Segment, 'branchId'>, me: Pick<Me, 'permissions'>) {
  const scope = me.permissions['campaign.create'];
  if (scope === undefined) return false;
  if (scope.all) return true;
  return segment.branchId !== null && scope.branchIds.includes(segment.branchId);
}

export function parseSegmentStatus(raw: string | null): SegmentStatus {
  return raw === 'luu-tru' ? 'archived' : 'active';
}
