'use client';

import type { StockBalance } from '@spamkt/shared';
import { useQueries } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { STOCK_KEY, useStockBalances } from './stock';

type ParsedQuantity = { unscaled: bigint; scale: number };

function parseQuantity(value: string): ParsedQuantity {
  const trimmed = value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return { unscaled: 0n, scale: 0 };
  const [, sign = '', integer = '0', fraction = ''] = match;
  const unscaled = BigInt(`${integer}${fraction}`);
  return { unscaled: sign === '-' ? -unscaled : unscaled, scale: fraction.length };
}

function formatQuantity(unscaled: bigint, scale: number): string {
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString();
  if (scale === 0) return `${negative ? '-' : ''}${digits}`;
  const padded = digits.padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

export function sumQuantities(values: readonly string[]): string {
  if (values.length === 0) return '0';
  const parsed = values.map(parseQuantity);
  const scale = parsed.reduce((max, { scale: current }) => Math.max(max, current), 0);
  const total = parsed.reduce(
    (sum, { unscaled, scale: current }) => sum + unscaled * 10n ** BigInt(scale - current),
    0n,
  );
  return formatQuantity(total, scale);
}

export function compareQuantities(a: string, b: string): -1 | 0 | 1 {
  const left = parseQuantity(a);
  const right = parseQuantity(b);
  const scale = Math.max(left.scale, right.scale);
  const leftValue = left.unscaled * 10n ** BigInt(scale - left.scale);
  const rightValue = right.unscaled * 10n ** BigInt(scale - right.scale);
  return leftValue === rightValue ? 0 : leftValue < rightValue ? -1 : 1;
}

export type StockedProduct = {
  productId: string;
  code: string;
  name: string;
  baseUnit: string;
  quantity: string;
  lotCount: number;
};

type Group = {
  productId: string;
  code: string;
  name: string;
  baseUnit: string;
  quantities: string[];
  lotCount: number;
};

export function groupBalances(rows: readonly StockBalance[], complete: boolean): StockedProduct[] {
  const groups: Group[] = [];
  for (const row of rows) {
    const positive = compareQuantities(row.quantity, '0') > 0;
    const last = groups[groups.length - 1];
    if (last && last.productId === row.productId) {
      if (positive) {
        last.quantities.push(row.quantity);
        if (row.lotCode !== null) last.lotCount += 1;
      }
      continue;
    }
    groups.push({
      productId: row.productId,
      code: row.productCode,
      name: row.productName,
      baseUnit: row.baseUnit,
      quantities: positive ? [row.quantity] : [],
      lotCount: positive && row.lotCode !== null ? 1 : 0,
    });
  }
  const kept = complete ? groups : groups.slice(0, -1);
  return kept
    .filter((group) => group.quantities.length > 0)
    .map((group) => ({
      productId: group.productId,
      code: group.code,
      name: group.name,
      baseUnit: group.baseUnit,
      quantity: sumQuantities(group.quantities),
      lotCount: group.lotCount,
    }));
}

export function useStockedProducts(input: { warehouseId: string; q?: string; enabled?: boolean }) {
  const { warehouseId, q, enabled = true } = input;
  const balances = useStockBalances({ warehouseId, ...(q ? { q } : {}) }, { enabled });
  const pages = balances.data?.pages ?? [];
  const pageCount = pages.length;
  const rows = pages.flatMap((page) => page.items);
  const complete = !balances.hasNextPage;
  const options = groupBalances(rows, complete);
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = balances;

  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage && !isError && pageCount < 3)
      void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, isError, pageCount, fetchNextPage]);

  return {
    options,
    isPending: balances.isPending,
    isError: balances.isError,
    refetch: balances.refetch,
  };
}

export type LineStock = {
  status: 'pending' | 'error' | 'ready';
  quantity: string;
};

export function useSourceStock(
  warehouseId: string,
  productIds: string[],
  enabled: boolean,
): Map<string, LineStock> {
  const session = useAuthSession();
  const ids = [...new Set(productIds)];
  const results = useQueries({
    queries: ids.map((productId) => ({
      queryKey: [...STOCK_KEY, 'line-stock', warehouseId, productId],
      enabled: enabled && !!warehouseId,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<string> => {
        const page = await unwrap(
          session.api().GET('/inventory/balances', {
            params: { query: { warehouseId, productId, limit: 50 } },
            signal,
          }),
        );
        return sumQuantities(page.items.map((item) => item.quantity));
      },
    })),
  });
  const stock = new Map<string, LineStock>();
  ids.forEach((productId, index) => {
    const result = results[index];
    if (!result) {
      stock.set(productId, { status: 'pending', quantity: '0' });
    } else if (result.isError) {
      stock.set(productId, { status: 'error', quantity: '0' });
    } else if (result.isSuccess) {
      stock.set(productId, {
        status: 'ready',
        quantity: typeof result.data === 'string' ? result.data : '0',
      });
    } else {
      stock.set(productId, { status: 'pending', quantity: '0' });
    }
  });
  return stock;
}
