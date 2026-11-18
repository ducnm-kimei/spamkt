import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

type PutBody = components['schemas']['PutBranchServiceBodyDto'];

export const branchServicesKey = (branchId: string) =>
  ['settings', 'booking', 'branch-services', branchId] as const;

export function useBranchServices(branchId: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: branchServicesKey(branchId),
    queryFn: async ({ signal }) => {
      const data = await unwrap(
        session.api().GET('/branches/{branchId}/services', {
          params: { path: { branchId } },
          signal,
        }),
      );
      return data.items;
    },
  });
}

export function usePutBranchService(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ serviceId, ...body }: { serviceId: string } & PutBody) =>
      unwrap(
        session.api().PUT('/branches/{branchId}/services/{serviceId}', {
          params: { path: { branchId, serviceId } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: branchServicesKey(branchId) }),
  });
}
