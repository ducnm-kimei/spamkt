'use client';
// S25-05: thin React Query hooks over the pure retail cart/stock model. Stock numbers are
// client-side hints; the API remains the authority and masks every phone on its own responses.
import { useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useProducts, type Product } from '@/lib/inventory/products';
import { useStockBalances } from '@/lib/inventory/stock';
import { WAREHOUSES_KEY, useWarehouses } from '@/lib/inventory/warehouses';
import { otherWarehouses, sellableByProduct, todayInVn } from '@/lib/retail/stock';

export const RETAIL_KEYS = { orders: ['retail', 'orders'] as const };
/** Hard cap on balance pages read for one branch catalog; the caller shows a truncated notice. */
export const MAX_BALANCE_PAGES = 40;
const MAX_OTHER_BALANCE_PAGES = 10;
const WAREHOUSES_PAGE = 50;

export type RetailCatalogStatus = 'pending' | 'ready' | 'noDefaultWarehouse' | 'error';
export type RetailTile = { product: Product; sellable: number };

/**
 * Active retail products and the active warehouses of a branch, joined with the lot balances of
 * the default warehouse. Product pages are loaded on demand; warehouse and balance pages are
 * fetched eagerly (balances stop at MAX_BALANCE_PAGES so one huge branch cannot hammer the API).
 */
export function useRetailCatalog({ branchId, q }: { branchId: string; q: string }) {
  const warehouseQuery = useWarehouses({ branchId, status: 'active' });
  const {
    hasNextPage: hasMoreWarehouses,
    isFetchingNextPage: fetchingWarehousePage,
    isError: warehousesFailed,
    fetchNextPage: fetchNextWarehousePage,
  } = warehouseQuery;
  useEffect(() => {
    if (hasMoreWarehouses && !fetchingWarehousePage && !warehousesFailed) {
      void fetchNextWarehousePage();
    }
  }, [hasMoreWarehouses, fetchingWarehousePage, warehousesFailed, fetchNextWarehousePage]);

  const warehousePages = warehouseQuery.data?.pages;
  const warehouses = useMemo(
    () => warehousePages?.flatMap((page) => page.items) ?? [],
    [warehousePages],
  );
  // The server already filtered by branchId; do not re-filter here.
  const defaultWarehouse = warehouses.find((warehouse) => warehouse.isDefault) ?? null;
  const hasDefaultWarehouse = defaultWarehouse !== null;

  const productQuery = useProducts({
    kind: 'retail',
    status: 'active',
    q: q.trim() || undefined,
  });
  const productPages = productQuery.data?.pages;
  const products = useMemo(() => productPages?.flatMap((page) => page.items) ?? [], [productPages]);
  const {
    hasNextPage: hasMoreProductPages,
    isFetchingNextPage: fetchingMoreProducts,
    fetchNextPage: fetchNextProductPage,
  } = productQuery;
  const fetchMoreProducts = useCallback(() => {
    if (hasMoreProductPages && !fetchingMoreProducts) void fetchNextProductPage();
  }, [hasMoreProductPages, fetchingMoreProducts, fetchNextProductPage]);

  const stockQuery = useStockBalances(
    { warehouseId: defaultWarehouse?.id },
    { enabled: hasDefaultWarehouse },
  );
  const {
    hasNextPage: hasMoreBalances,
    isFetchingNextPage: fetchingBalancePage,
    isError: balancesFailed,
    fetchNextPage: fetchNextBalancePage,
  } = stockQuery;
  const balancePages = stockQuery.data?.pages;
  const balancePageCount = balancePages?.length ?? 0;
  useEffect(() => {
    if (
      hasDefaultWarehouse &&
      hasMoreBalances &&
      !fetchingBalancePage &&
      !balancesFailed &&
      balancePageCount < MAX_BALANCE_PAGES
    ) {
      void fetchNextBalancePage();
    }
  }, [
    hasDefaultWarehouse,
    hasMoreBalances,
    fetchingBalancePage,
    balancesFailed,
    balancePageCount,
    fetchNextBalancePage,
  ]);

  // Recompute the Vietnam calendar day whenever the balances query delivers fresh data.
  const today = useMemo(() => todayInVn(), [stockQuery.dataUpdatedAt]);
  const rows = useMemo(() => balancePages?.flatMap((page) => page.items) ?? [], [balancePages]);
  const sellable = useMemo(() => sellableByProduct(rows, today), [rows, today]);
  const tiles = useMemo(
    () =>
      products.map((product) => ({
        product,
        sellable: sellable.get(product.id) ?? 0,
      })),
    [products, sellable],
  );

  const balancesReady = hasDefaultWarehouse && stockQuery.data !== undefined;
  const sellableOf = useCallback(
    (productId: string): number | null => (balancesReady ? (sellable.get(productId) ?? 0) : null),
    [balancesReady, sellable],
  );

  let status: RetailCatalogStatus;
  if (
    warehouseQuery.isError ||
    productQuery.isError ||
    (hasDefaultWarehouse && stockQuery.isError)
  ) {
    status = 'error';
  } else if (warehouseQuery.isPending) {
    status = 'pending';
  } else if (!hasDefaultWarehouse) {
    status = 'noDefaultWarehouse';
  } else if (productQuery.isPending || stockQuery.isPending) {
    status = 'pending';
  } else {
    status = 'ready';
  }

  const truncated = Boolean(hasMoreBalances && balancePageCount >= MAX_BALANCE_PAGES);

  return {
    status,
    warehouses,
    defaultWarehouse,
    tiles,
    truncated,
    hasMoreProducts: hasMoreProductPages === true,
    fetchMoreProducts,
    isFetchingMore: fetchingMoreProducts,
    sellableOf,
  };
}

/**
 * Lot balances of one product grouped by other warehouses (default warehouse and expired lots
 * dropped), with warehouse names from the warehouses list. Nothing is fetched until enabled.
 */
export function useOtherStock({
  productId,
  defaultWarehouseId,
  enabled,
}: {
  productId: string | null;
  defaultWarehouseId: string | null;
  enabled: boolean;
}) {
  const session = useAuthSession();
  const balances = useStockBalances(
    { productId: productId ?? undefined },
    { enabled: enabled && productId !== null },
  );
  const {
    hasNextPage: hasMoreBalances,
    isFetchingNextPage: fetchingBalancePage,
    isError: balancesFailed,
    fetchNextPage: fetchNextBalancePage,
  } = balances;
  const balancePages = balances.data?.pages;
  const balancePageCount = balancePages?.length ?? 0;
  useEffect(() => {
    if (
      enabled &&
      productId !== null &&
      hasMoreBalances &&
      !fetchingBalancePage &&
      !balancesFailed &&
      balancePageCount < MAX_OTHER_BALANCE_PAGES
    ) {
      void fetchNextBalancePage();
    }
  }, [
    enabled,
    productId,
    hasMoreBalances,
    fetchingBalancePage,
    balancesFailed,
    balancePageCount,
    fetchNextBalancePage,
  ]);

  // useAllWarehouses/useWarehouses expose no `enabled`, and a hook cannot be mounted conditionally.
  // This query shares the exact key of useAllWarehouses so the cache entry is the same, but stays
  // idle until other-stock hints are actually requested.
  const namesQuery = useInfiniteQuery({
    queryKey: [...WAREHOUSES_KEY, 'list', { status: 'all', branchId: undefined }],
    enabled,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET('/inventory/warehouses', {
          params: {
            query: {
              limit: WAREHOUSES_PAGE,
              status: 'all',
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const {
    hasNextPage: hasMoreNames,
    isFetchingNextPage: fetchingNamePage,
    isError: namesFailed,
    fetchNextPage: fetchNextNamePage,
  } = namesQuery;
  useEffect(() => {
    if (enabled && hasMoreNames && !fetchingNamePage && !namesFailed) {
      void fetchNextNamePage();
    }
  }, [enabled, hasMoreNames, fetchingNamePage, namesFailed, fetchNextNamePage]);

  const namePages = namesQuery.data?.pages;
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const page of namePages ?? []) {
      for (const warehouse of page.items) map.set(warehouse.id, warehouse.name);
    }
    return map;
  }, [namePages]);

  const today = useMemo(() => todayInVn(), [balances.dataUpdatedAt]);
  const rows = useMemo(() => balancePages?.flatMap((page) => page.items) ?? [], [balancePages]);
  const others = useMemo(
    () => otherWarehouses(rows, defaultWarehouseId ?? '', today, names),
    [rows, defaultWarehouseId, today, names],
  );
  const isPending = enabled && productId !== null && (balances.isPending || namesQuery.isPending);

  return { others, isPending };
}
