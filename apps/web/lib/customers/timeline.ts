'use client';
// S3-18f; US-CUS-07; brainstorm §3.8; invariants 2, 7: the customer timeline query and the pure
// day grouping. The server filters every item kind by its own permission; nothing here keeps item
// text anywhere but the query cache.
import { DISPLAY_TIME_ZONE, type TimelineItem } from '@spamkt/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

/** The filter choices: the `kinds` query value of each (`all` sends none). */
export const TIMELINE_GROUPS = {
  all: undefined,
  messages: 'conversation_day',
  appointments: 'appointment',
  campaign: 'campaign',
  exchanges: 'order_return,package_conversion',
  notes: 'internal_note,customer_note',
  assignees: 'assignee',
  profile: 'profile_change,merge',
  consent: 'consent',
  clinical: 'clinical',
} as const;
export type TimelineGroup = keyof typeof TIMELINE_GROUPS;
export const TIMELINE_PAGE = 30;

/** `GET /customers/{id}/timeline`, newest first, older pages through `cursor`. */
export function useCustomerTimeline(id: string, group: TimelineGroup) {
  const session = useAuthSession();
  const kinds = TIMELINE_GROUPS[group];
  return useInfiniteQuery({
    queryKey: ['customers', 'timeline', id, group] as const,
    queryFn: async ({ pageParam }) => {
      const page = await unwrap(
        session.api().GET('/customers/{id}/timeline', {
          params: {
            path: { id },
            query: {
              limit: TIMELINE_PAGE,
              ...(kinds === undefined ? {} : { kinds }),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      );
      // The generated union names its variants by DTO; the wire value is the shared `kind`.
      return {
        items: page.items as unknown as TimelineItem[],
        nextCursor: page.nextCursor,
      };
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 30_000,
    retry: false,
  });
}

const dayKey = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPLAY_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

export interface DayGroup {
  /** `today`, `yesterday` or `dd/MM/yyyy` (Asia/Ho_Chi_Minh). */
  label: string;
  items: TimelineItem[];
}

/** Groups consecutive items of the same Vietnamese day; the input order (newest first) is kept. */
export function groupByDay(items: readonly TimelineItem[], now: Date): DayGroup[] {
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getTime() - 24 * 3_600_000));
  const groups: DayGroup[] = [];
  let lastKey = '';
  for (const item of items) {
    const key = dayKey(new Date(item.at));
    if (key !== lastKey || groups.length === 0) {
      const [y, m, d] = key.split('-');
      const label = key === today ? 'today' : key === yesterday ? 'yesterday' : `${d}/${m}/${y}`;
      groups.push({ label, items: [] });
      lastKey = key;
    }
    groups[groups.length - 1]?.items.push(item);
  }
  return groups;
}

/** `HH:mm` in Asia/Ho_Chi_Minh. */
export function timeOf(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}
