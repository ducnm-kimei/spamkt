'use client';

import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';

export type PurchaseOrderPage =
  operations['listPurchaseOrders']['responses'][200]['content']['application/json'];
export type PurchaseOrder = PurchaseOrderPage['items'][number];
export type PurchaseOrderDetail =
  operations['getPurchaseOrder']['responses'][200]['content']['application/json'];
export type PurchaseOrderStatus = PurchaseOrder['status'];
export type PurchaseOrderFilters = Pick<
  NonNullable<operations['listPurchaseOrders']['parameters']['query']>,
  'status' | 'supplierId' | 'warehouseId'
>;
export const PURCHASE_ORDERS_KEY = [...INVENTORY_QUERY_KEY, 'purchase-orders'] as const;
export const purchaseOrderDetailKey = (generation: number, orderId: string | null) =>
  [...PURCHASE_ORDERS_KEY, generation, 'detail', orderId] as const;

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
