'use client';

import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';

export type PurchaseOrderPage =
  operations['listPurchaseOrders']['responses'][200]['content']['application/json'];
export type PurchaseOrder = PurchaseOrderPage['items'][number];
export type PurchaseOrderDetail =
  operations['getPurchaseOrder']['responses'][200]['content']['application/json'];
type InventorySettings =
  operations['getInventorySettings']['responses'][200]['content']['application/json'];
type PurchaseOrderApprovalBody =
  operations['approvePurchaseOrder']['requestBody']['content']['application/json'];
type PurchaseOrderCancellationBody =
  operations['cancelPurchaseOrder']['requestBody']['content']['application/json'];
type PurchaseOrderCloseBody =
  operations['closePurchaseOrder']['requestBody']['content']['application/json'];
export type PurchaseOrderStatus = PurchaseOrder['status'];
export type PurchaseOrderFilters = Pick<
  NonNullable<operations['listPurchaseOrders']['parameters']['query']>,
  'status' | 'supplierId' | 'warehouseId'
>;
export const PURCHASE_ORDERS_KEY = [...INVENTORY_QUERY_KEY, 'purchase-orders'] as const;
export const purchaseOrderDetailKey = (generation: number, orderId: string | null) =>
  [...PURCHASE_ORDERS_KEY, generation, 'detail', orderId] as const;

export function usePurchaseOrderApprovalSettings(generation: number, enabled: boolean) {
  const session = useAuthSession();
  return useQuery<InventorySettings>({
    queryKey: [...INVENTORY_QUERY_KEY, 'approval-settings', generation],
    enabled: (query) => enabled && query.state.status !== 'error',
    retry: false,
    retryOnMount: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }): Promise<InventorySettings> => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(session.api().GET('/inventory/settings', { signal })),
      );
    },
  });
}

export function useApprovePurchaseOrder(generation: number) {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    mutationFn: ({ id, expectedVersion }: { id: string } & PurchaseOrderApprovalBody) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().POST('/inventory/purchase-orders/{id}/approve', {
            params: { path: { id: id.toLowerCase() } },
            body: { expectedVersion },
          }),
        ),
      );
    },
  });
}

export function useCancelPurchaseOrder(generation: number) {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    mutationFn: ({
      id,
      reason,
      expectedVersion,
    }: { id: string } & PurchaseOrderCancellationBody) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().POST('/inventory/purchase-orders/{id}/cancel', {
            params: { path: { id: id.toLowerCase() } },
            body: { reason, expectedVersion },
          }),
        ),
      );
    },
  });
}

export function useClosePurchaseOrder(generation: number) {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    mutationFn: ({ id, reason, expectedVersion }: { id: string } & PurchaseOrderCloseBody) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().POST('/inventory/purchase-orders/{id}/close', {
            params: { path: { id: id.toLowerCase() } },
            body: { reason, expectedVersion },
          }),
        ),
      );
    },
  });
}

export function usePurchaseOrders(generation: number, filters: PurchaseOrderFilters) {
  const session = useAuthSession();
  const { status, supplierId, warehouseId } = filters;
  return useInfiniteQuery({
    queryKey: [...PURCHASE_ORDERS_KEY, generation, 'list', { status, supplierId, warehouseId }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/purchase-orders', {
            params: {
              query: {
                limit: 50,
                ...(status ? { status } : {}),
                ...(supplierId ? { supplierId } : {}),
                ...(warehouseId ? { warehouseId } : {}),
                ...(pageParam ? { cursor: pageParam } : {}),
              },
            },
            signal,
          }),
        ),
      );
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function usePurchaseOrderDetail(generation: number, orderId: string | null) {
  const session = useAuthSession();
  const selectedId = orderId?.toLowerCase() ?? null;
  return useQuery({
    queryKey: purchaseOrderDetailKey(generation, selectedId),
    enabled: selectedId !== null,
    retry: false,
    queryFn: ({ signal }) => {
      if (selectedId === null) throw new DOMException('No order selected', 'AbortError');
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/purchase-orders/{id}', {
            params: { path: { id: selectedId } },
            signal,
          }),
        ),
      );
    },
  });
}
