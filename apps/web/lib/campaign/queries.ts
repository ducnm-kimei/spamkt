'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CampaignRecipientViewStatus, CampaignStatus } from '@spamkt/shared';
import { useEffect, useRef } from 'react';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import type { EligibilityBody } from './continuous';

export const CAMPAIGNS_KEY = ['campaigns'] as const;
export const CAMPAIGN_REPORT_KEY = ['campaign-report'] as const;
export const CAMPAIGNS_PATH = '/campaigns';
export const CAMPAIGN_PATH = '/campaigns/{id}';
export const CAMPAIGN_HISTORY_PATH = '/campaigns/{id}/history';
export const CAMPAIGN_REPORT_PATH = '/campaigns/{id}/report';
export const CAMPAIGN_RECIPIENTS_PATH = '/campaigns/{id}/recipients';
export const CAMPAIGN_REPLIES_PATH = '/campaigns/{id}/replies';
export const CAMPAIGN_CANCEL_PATH = '/campaigns/{id}/cancel';
export const CAMPAIGN_PAUSE_PATH = '/campaigns/{id}/pause';
export const CAMPAIGN_RESUME_PATH = '/campaigns/{id}/resume';
export const CAMPAIGN_SUBMIT_PATH = '/campaigns/{id}/submit';
export const CAMPAIGN_SCHEDULE_PATH = '/campaigns/{id}/schedule';
export const CAMPAIGN_APPROVE_PATH = '/campaigns/{id}/approve';
export const CAMPAIGN_REJECT_PATH = '/campaigns/{id}/reject';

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

export function useCampaign(id: string, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...CAMPAIGNS_KEY, 'detail', id],
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET(CAMPAIGN_PATH, { params: { path: { id } }, signal })),
  });
}

export function useCampaignHistory(id: string, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...CAMPAIGNS_KEY, 'history', id],
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET(CAMPAIGN_HISTORY_PATH, { params: { path: { id } }, signal })),
  });
}

export function useCampaignReport(
  id: string,
  range: { from: string; to: string },
  enabled: boolean,
) {
  const session = useAuthSession();
  const { from, to } = range;
  return useQuery({
    queryKey: [...CAMPAIGN_REPORT_KEY, id, from, to],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET(CAMPAIGN_REPORT_PATH, {
          params: { path: { id }, query: from && to ? { from, to } : {} },
          signal,
        }),
      ),
  });
}

export function useCampaignReplies(id: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...CAMPAIGNS_KEY, 'replies', id],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET(CAMPAIGN_REPLIES_PATH, {
          params: {
            path: { id },
            query: { limit: 30, ...(pageParam ? { cursor: pageParam } : {}) },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useCampaignRecipients(
  id: string,
  filter: {
    status: CampaignRecipientViewStatus | null;
    reason: string | null;
    step: number | null;
  },
  enabled = true,
) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...CAMPAIGNS_KEY, 'recipients', id, filter.status, filter.reason, filter.step],
    enabled,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET(CAMPAIGN_RECIPIENTS_PATH, {
          params: {
            path: { id },
            query: {
              limit: 30,
              ...(filter.status ? { status: filter.status } : {}),
              ...(filter.reason ? { reason: filter.reason } : {}),
              ...(filter.step !== null ? { step: filter.step } : {}),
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
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );
  useRealtimeSync(['campaign.changed'], () => {
    void client.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void client.invalidateQueries({ queryKey: CAMPAIGN_REPORT_KEY });
    }, 2000);
  });
}

type CampaignAction = 'pause' | 'resume' | 'cancel' | 'submit' | 'schedule' | 'approve';
const ACTION_PATHS: Record<
  CampaignAction,
  | typeof CAMPAIGN_PAUSE_PATH
  | typeof CAMPAIGN_RESUME_PATH
  | typeof CAMPAIGN_CANCEL_PATH
  | typeof CAMPAIGN_SUBMIT_PATH
  | typeof CAMPAIGN_SCHEDULE_PATH
  | typeof CAMPAIGN_APPROVE_PATH
> = {
  pause: CAMPAIGN_PAUSE_PATH,
  resume: CAMPAIGN_RESUME_PATH,
  cancel: CAMPAIGN_CANCEL_PATH,
  submit: CAMPAIGN_SUBMIT_PATH,
  schedule: CAMPAIGN_SCHEDULE_PATH,
  approve: CAMPAIGN_APPROVE_PATH,
};

export function useCampaignAction(kind: CampaignAction) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) => {
      const request = { params: { path: { id } }, body: { version } };
      return unwrap(session.api().POST(ACTION_PATHS[kind], request));
    },
    onSettled: () => client.invalidateQueries({ queryKey: CAMPAIGNS_KEY }),
  });
}

export function useRejectCampaign() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version, reason }: { id: string; version: number; reason: string }) =>
      unwrap(
        session.api().POST(CAMPAIGN_REJECT_PATH, {
          params: { path: { id } },
          body: { version, reason },
        }),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: CAMPAIGNS_KEY }),
  });
}

type CreateCampaignBody = components['schemas']['CreateCampaignBodyDto'];
type PatchCampaignBody = components['schemas']['PatchCampaignBodyDto'];

export function useCreateCampaign() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateCampaignBody) => unwrap(session.api().POST(CAMPAIGNS_PATH, { body })),
    onSettled: () => client.invalidateQueries({ queryKey: CAMPAIGNS_KEY }),
  });
}

export function usePatchCampaign() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: PatchCampaignBody }) =>
      unwrap(session.api().PATCH(CAMPAIGN_PATH, { params: { path: { id } }, body })),
    onSettled: () => client.invalidateQueries({ queryKey: CAMPAIGNS_KEY }),
  });
}

export function useEligibilityPreview() {
  const session = useAuthSession();
  return useMutation({
    retry: false,
    mutationFn: (body: EligibilityBody) =>
      unwrap(
        session.api().POST('/campaigns/eligibility-preview', {
          // The generated DTO requires inactiveDays even for segment_entry; shared zod is canonical.
          body: body as components['schemas']['CampaignEligibilityPreviewBodyDto'],
        }),
      ),
  });
}
