import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
type CreateBody = components['schemas']['CreateBookingResourceBodyDto'];
type UpdateBody = components['schemas']['UpdateBookingResourceBodyDto'];
type BulkBody = components['schemas']['SetBookingResourceCountsBodyDto'];
export const resourcesKey = (branchId: string) =>
  ['settings', 'booking', 'resources', branchId] as const;

export function useResources(branchId: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: resourcesKey(branchId),
    enabled: !!branchId,
    queryFn: async () =>
      (
        await unwrap(
          session.api().GET('/branches/{branchId}/resources', {
            params: { path: { branchId }, query: { includeArchived: 'true' } },
          }),
        )
      ).items,
  });
}
export function useCreateResource(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Pick<CreateBody, 'name' | 'kind'>) =>
      unwrap(
        session
          .api()
          .POST('/branches/{branchId}/resources', { params: { path: { branchId } }, body }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: resourcesKey(branchId) }),
  });
}
export function useBulkResources(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: BulkBody) =>
      unwrap(
        session.api().POST('/branches/{branchId}/resources/bulk', {
          params: { path: { branchId } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: resourcesKey(branchId) }),
  });
}
export function useUpdateResource(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ resourceId, ...body }: { resourceId: string } & UpdateBody) =>
      unwrap(
        session.api().PATCH('/branches/{branchId}/resources/{resourceId}', {
          params: { path: { branchId, resourceId } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: resourcesKey(branchId) }),
  });
}
