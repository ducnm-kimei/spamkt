'use client';

import type { CustomerExportRequest, CustomerExportStatus } from '@spamkt/shared';
import { API_ERROR_CODES } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import type { CustomerListFilters } from '@/lib/customers/queries';

export const EXPORT_POLL_MS = 2000;

export type ExportProblem = 'limit' | 'unavailable' | 'forbidden' | 'generic';

export const EXPORT_KEYS = {
  status: (id: string | null) => ['customers', 'export', id] as const,
} as const;

export function exportRequestOf(filters: CustomerListFilters): CustomerExportRequest {
  const request: CustomerExportRequest = {};
  if (filters.tagId) request.tagId = [filters.tagId];
  if (filters.source) request.source = filters.source;
  if (filters.tier) request.tier = filters.tier;
  if (filters.stage) request.stage = filters.stage;
  if (filters.assigneeUserId) request.assigneeUserId = filters.assigneeUserId;
  return request;
}

export function exportProblem(error: unknown): ExportProblem {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === API_ERROR_CODES.EXPORT_LIMIT) return 'limit';
  if (error.status === 503) return 'unavailable';
  if (error.status === 403 || error.status === 404) return 'forbidden';
  return 'generic';
}

export function isExportFinished(status: CustomerExportStatus['status']): boolean {
  return status === 'ready' || status === 'failed' || status === 'expired';
}

export function useCreateExport() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (filters: CustomerListFilters) =>
      unwrap(session.api().POST('/customers/exports', { body: exportRequestOf(filters) })),
    onSuccess: (data) => {
      client.setQueryData(EXPORT_KEYS.status(data.id), data);
    },
  });
}

export function useExportStatus(id: string | null) {
  const session = useAuthSession();
  return useQuery({
    queryKey: EXPORT_KEYS.status(id),
    enabled: id !== null,
    retry: false,
    queryFn: () =>
      unwrap(session.api().GET('/customers/exports/{id}', { params: { path: { id: id ?? '' } } })),
    refetchInterval: (current) =>
      current.state.error || (current.state.data && isExportFinished(current.state.data.status))
        ? false
        : EXPORT_POLL_MS,
  });
}

export async function downloadExport(session: AuthSession, id: string): Promise<void> {
  const { url } = await unwrap(
    session.api().GET('/customers/exports/{id}/download', { params: { path: { id } } }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.rel = 'noopener noreferrer';
  anchor.download = '';
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}
