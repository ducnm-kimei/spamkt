'use client';

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { CampaignStatus } from '@spamkt/shared';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';

export const CAMPAIGNS_KEY = ['campaigns'] as const;
export const CAMPAIGNS_PATH = '/campaigns';
export const CAMPAIGN_PAUSE_PATH = '/campaigns/{id}/pause';
export const CAMPAIGN_RESUME_PATH = '/campaigns/{id}/resume';

export function useCampaignList(status: CampaignStatus | null, enabled = true) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...CAMPAIGNS_KEY, 'list', status],
    enabled,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET(CAMPAIGNS_PATH, {
          params: {
            query: {
              limit: 30,
              ...(status ? { status } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

// Always reload: the payload is never patched into the cache.
export function useCampaignRealtime() {
  const client = useQueryClient();
  useRealtimeSync(['campaign.changed'], () => {
    void client.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
  });
}

export function useCampaignAction(kind: 'pause' | 'resume') {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) => {
      const request = { params: { path: { id } }, body: { version } };
      if (kind === 'pause') return unwrap(session.api().POST(CAMPAIGN_PAUSE_PATH, request));
      return unwrap(session.api().POST(CAMPAIGN_RESUME_PATH, request));
    },
    onSettled: () => client.invalidateQueries({ queryKey: CAMPAIGNS_KEY }),
  });
}
