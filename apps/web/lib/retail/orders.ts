'use client';
// S25-05h; invariants 2, 7: the recent orders of one branch. Display filters only: the API checks
// customer.order and scope on every call and masks every phone in the answer.
import { DISPLAY_TIME_ZONE } from '@spamkt/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { RETAIL_KEYS } from './queries';

export type BranchOrder = components['schemas']['BranchOrderDto'];

/** `''` means "no filter". */
export interface OrderFilters {
  from: string;
  to: string;
  createdBy: string;
}

export const NO_FILTERS: OrderFilters = { from: '', to: '', createdBy: '' };
const ORDERS_PAGE = 30;

/** ISO dates compare as text. */
export const filtersInvalid = (filters: OrderFilters): boolean =>
  filters.from !== '' && filters.to !== '' && filters.from > filters.to;

export function useBranchOrders({
  branchId,
  filters,
  enabled,
}: {
  branchId: string;
  filters: OrderFilters;
  enabled: boolean;
}) {
  const session = useAuthSession();
  const { from, to, createdBy } = filters;
  return useInfiniteQuery({
    queryKey: [...RETAIL_KEYS.orders, { branchId, from, to, createdBy }],
    retry: false,
    enabled: enabled && !filtersInvalid(filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/orders', {
          params: {
            query: {
              branchId,
              limit: ORDERS_PAGE,
              ...(from ? { from } : {}),
              ...(to ? { to } : {}),
              ...(createdBy ? { createdBy } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

const TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** `dd/MM HH:mm` in the display time zone. */
export function orderTime(iso: string): string {
  const parts = Object.fromEntries(
    TIME_FORMAT.formatToParts(new Date(iso)).map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month} ${parts.hour}:${parts.minute}`;
}

/** The first `max` line names and how many more lines there are. */
export function itemSummary(
  order: Pick<BranchOrder, 'items'>,
  max = 2,
): { names: string[]; more: number } {
  const names = order.items.map(
    (i) => i.productName ?? i.serviceName ?? i.packageTitle ?? i.voucherName ?? '',
  );
  return { names: names.slice(0, max), more: Math.max(0, names.length - max) };
}
