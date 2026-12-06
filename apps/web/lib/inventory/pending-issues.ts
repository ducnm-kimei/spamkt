'use client';

import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { canManageAll } from './access';
import { managesWarehouse } from './alerts';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';
import type { Warehouse } from './warehouses';

export type PendingPage =
  operations['listPendingIssues']['responses'][200]['content']['application/json'];
export type PendingIssue = PendingPage['items'][number];
export const PENDING_ISSUES_KEY = [...INVENTORY_QUERY_KEY, 'pending-issues'] as const;
export const canManageIssue = (me: Me, issue: PendingIssue, warehouses: Warehouse[]) => {
  if (issue.resolution) return false;
  if (issue.warehouseId === null) return canManageAll(me);
  const warehouse = warehouses.find((w) => w.id.toLowerCase() === issue.warehouseId?.toLowerCase());
  return warehouse !== undefined && managesWarehouse(me, warehouse);
};

export function usePendingIssues(generation: number, access: string, warehouseId?: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...PENDING_ISSUES_KEY, generation, access, { warehouseId }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/pending-issues', {
            params: {
              query: {
                status: 'open',
                limit: 50,
                ...(warehouseId ? { warehouseId } : {}),
                ...(pageParam ? { cursor: pageParam } : {}),
              },
            },
            signal,
          }),
        ),
      ),
    getNextPageParam: (page, _pages, _last, params) =>
      page.nextCursor && !params.includes(page.nextCursor) ? page.nextCursor : undefined,
  });
}

export function usePendingIssueAction(generation: number) {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: (action: { id: string; reason?: string }) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        action.reason === undefined
          ? unwrap(
              session.api().POST('/inventory/pending-issues/{id}/retry', {
                params: { path: { id: action.id } },
              }),
            )
          : unwrap(
              session.api().POST('/inventory/pending-issues/{id}/dismiss', {
                params: { path: { id: action.id } },
                body: { reason: action.reason },
              }),
            ),
      );
    },
  });
}
