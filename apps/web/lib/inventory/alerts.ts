'use client';

import { minLevelsPutBodySchema, type AlertPage } from '@spamkt/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { manageCoversBranch, manageCoversCentral } from './access';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';
import type { Warehouse } from './warehouses';

export type AlertKind = 'low_stock' | 'expiring' | 'expired';
export type StockAlert = AlertPage['items'][number];
export const ALERTS_KEY = [...INVENTORY_QUERY_KEY, 'alerts'] as const;
export const inventoryReaderContext = (me: Me) =>
  JSON.stringify([
    me.user.id.toLowerCase(),
    me.permissions['inventory.view'],
    me.permissions['inventory.manage'],
  ]);
export const validInventoryId = (value: string) =>
  minLevelsPutBodySchema.shape.warehouseId.safeParse(value).success;
export const protectedInventoryError = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);
export const managesWarehouse = (me: Me, warehouse: Warehouse) =>
  warehouse.branchId === null
    ? manageCoversCentral(me)
    : manageCoversBranch(me, warehouse.branchId);

// Preserve duplicate snapshots here: purchase prefill must detect disagreements, not pick a winner.
export async function inventoryPages<T>(
  request: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await request(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error('Repeated inventory cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

export function useAlertWarehouses(generation: number, access: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...ALERTS_KEY, 'warehouses', generation, access],
    retry: false,
    queryFn: ({ signal }) =>
      runInventoryRequest(session, async () => {
        const items = await inventoryPages((cursor) =>
          unwrap(
            session.api().GET('/inventory/warehouses', {
              params: { query: { limit: 50, status: 'all', ...(cursor ? { cursor } : {}) } },
              signal,
            }),
          ),
        );
        return [...new Map(items.map((w) => [w.id.toLowerCase(), w])).values()];
      }),
  });
}

export function useAlerts(
  generation: number,
  access: string,
  kind: AlertKind,
  warehouseId?: string,
) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...ALERTS_KEY, 'list', generation, access, { kind, warehouseId }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/alerts', {
            params: {
              query: {
                limit: 50,
                kind,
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

export const alertRowKey = (row: StockAlert) =>
  JSON.stringify([
    row.kind,
    row.warehouseId.toLowerCase(),
    row.productId.toLowerCase(),
    row.kind === 'low_stock' ? null : row.lotCode,
    row.kind === 'low_stock' ? null : row.expiryDate,
  ]);

// Decimal strings stay exact, including the upper end of numeric(14,3).
export function inventoryQuantity(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  const decimal = fraction.replace(/0+$/, '');
  return `${whole}${decimal ? `,${decimal}` : ''}`;
}
