'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { PreviewBody } from './preview';
import type { SegmentStatus } from './segment';

export const SEGMENTS_KEY = ['segments'] as const;
export const SEGMENTS_PATH = '/segments';
export const SEGMENT_PATH = '/segments/{id}';
export const SEGMENT_PREVIEW_PATH = '/segments/preview';

type CreateBody = components['schemas']['CreateSegmentBodyDto'];
type PatchBody = components['schemas']['PatchSegmentBodyDto'];

export function useSegmentList(status: SegmentStatus, enabled = true) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...SEGMENTS_KEY, 'list', status],
    enabled,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET(SEGMENTS_PATH, {
          params: { query: { limit: 30, status, ...(pageParam ? { cursor: pageParam } : {}) } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useSegment(id: string, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...SEGMENTS_KEY, 'detail', id],
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET(SEGMENT_PATH, { params: { path: { id } }, signal })),
  });
}

export function useCreateSegment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Pick<CreateBody, 'name' | 'branchId' | 'filter'>) =>
      unwrap(session.api().POST(SEGMENTS_PATH, { body: { ...body, filterVersion: 1 } })),
    onSettled: () => client.invalidateQueries({ queryKey: SEGMENTS_KEY }),
  });
}

export function usePatchSegment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: PatchBody }) =>
      unwrap(session.api().PATCH(SEGMENT_PATH, { params: { path: { id } }, body })),
    onSettled: () => client.invalidateQueries({ queryKey: SEGMENTS_KEY }),
  });
}

/** S6-13c: counts only; nothing is cached or invalidated, and a failure is not retried. */
export function useSegmentPreview() {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    mutationFn: (body: PreviewBody) => unwrap(session.api().POST(SEGMENT_PREVIEW_PATH, { body })),
  });
}
