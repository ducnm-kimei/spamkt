// GET /calls of the signed-in staff member (S36-05): one cache entry for the call dock and the duty
// bar. The dock alone keeps it fresh (poll and realtime); the bar only reads it.
import type { StaffCallList } from '@spamkt/shared';
import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { scopedQueryKey } from '@/lib/query-keys';

export type CallList = StaffCallList;

export const callsKeyOf = (tenantId: string, userId: string) =>
  scopedQueryKey({ tenantId, userId, branchId: null }, 'calls');

export function useCalls(
  tenantId: string,
  userId: string,
  options?: Pick<UseQueryOptions<CallList>, 'refetchInterval' | 'refetchIntervalInBackground'>,
) {
  const session = useAuthSession();
  return useQuery<CallList>({
    queryKey: callsKeyOf(tenantId, userId),
    queryFn: () => unwrap(session.api().GET('/calls')),
    ...options,
  });
}
