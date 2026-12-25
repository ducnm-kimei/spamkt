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
    mutationFn: ({
      filterVersion,
      ...body
    }: Pick<CreateBody, 'name' | 'branchId' | 'filter'> & { filterVersion?: 1 | 2 }) =>
      unwrap(
        session.api().POST(SEGMENTS_PATH, {
          body: { ...body, filterVersion: filterVersion ?? 1 },
        }),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: SEGMENTS_KEY }),
  });
}

/** Confirms a previewed list into a new segment. */
export function useUploadSegment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      importId,
      ...body
    }: components['schemas']['UploadSegmentBodyDto'] & { importId: string }) =>
      unwrap(
        session.api().POST('/customers/match-imports/{id}/segment', {
          params: { path: { id: importId } },
          body,
        }),
      ),
    // The preview in the cache does not know its segment: without this its progress never starts.
    onSuccess: (_, { importId }) =>
      client.invalidateQueries({ queryKey: ['customers', 'match-import', importId] }),
    onSettled: () => client.invalidateQueries({ queryKey: SEGMENTS_KEY }),
  });
}

export function useCustomerSearch(q: string, enabled: boolean) {
  const session = useAuthSession();
  const length = Array.from(q).length;
  return useQuery({
    queryKey: ['customers', 'segment-search', q],
    enabled: enabled && length >= 2 && length <= 100,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/customers', {
          params: { query: { q, limit: 10 } },
          signal,
        }),
      ),
  });
}

export function useCustomerLookup(ids: readonly string[], enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['customers', 'lookup', [...ids].sort()],
    enabled: enabled && ids.length > 0,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().POST('/customers/lookup', {
          body: { ids: [...ids] },
          signal,
        }),
      ),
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
