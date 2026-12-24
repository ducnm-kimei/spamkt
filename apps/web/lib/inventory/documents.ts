'use client';

import type { StockDocument, StockDocumentKind, StockDocumentSummary } from '@spamkt/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { canManageAll, manageCoversBranch } from './access';
import { STOCK_KEY } from './stock';
import type { Warehouse } from './warehouses';

export const DOCUMENTS_KEY = [...STOCK_KEY, 'documents'] as const;

export function canReverseDocument(
  me: Pick<Me, 'permissions'>,
  doc: Pick<StockDocument, 'kind' | 'source' | 'warehouseId' | 'destWarehouseId'>,
  warehouses: ReadonlyMap<string, Warehouse>,
): boolean {
  if (!can(me, 'inventory.manage') || doc.source === 'purchase_receipt') return false;
  // The server always refuses these; a sale is undone by cancelling or returning its order.
  if (doc.kind === 'reversal' || doc.kind === 'sale_issue' || doc.kind === 'sale_return')
    return false;
  return [doc.warehouseId, doc.destWarehouseId].every((id) => {
    if (id === null) return true;
    const warehouse = warehouses.get(id.toLowerCase());
    return (
      warehouse !== undefined &&
      (warehouse.branchId === null ? canManageAll(me) : manageCoversBranch(me, warehouse.branchId))
    );
  });
}
export function creatorKey(createdBy: string | null, meId: string): 'system' | 'me' | 'other' {
  return createdBy === null
    ? 'system'
    : createdBy.toLowerCase() === meId.toLowerCase()
      ? 'me'
      : 'other';
}

export function useStockDocuments(filters: { warehouseId?: string; kind?: StockDocumentKind }) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...DOCUMENTS_KEY, 'list', filters],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({
      pageParam,
      signal,
    }): Promise<{ items: StockDocumentSummary[]; nextCursor: string | null }> =>
      unwrap(
        session.api().GET('/inventory/documents', {
          params: {
            query: { limit: 50, ...filters, ...(pageParam ? { cursor: pageParam } : {}) },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useStockDocument(id: string | null) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...DOCUMENTS_KEY, 'detail', id],
    enabled: id !== null,
    retry: false,
    queryFn: ({ signal }): Promise<StockDocument> =>
      unwrap(
        session.api().GET('/inventory/documents/{id}', {
          params: { path: { id: id ?? '' } },
          signal,
        }),
      ),
  });
}

export function useReverseStockDocument() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: (id: string) =>
      unwrap(
        session.api().POST('/inventory/documents/{id}/reversal', {
          params: { path: { id } },
          body: {},
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: STOCK_KEY }),
  });
}

export function usePostStockDocument() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      key,
      body,
    }: {
      key: string;
      body: components['schemas']['StockDocumentBodyDto'];
    }) =>
      unwrap(
        session.api().POST('/inventory/documents', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: STOCK_KEY }),
  });
}
