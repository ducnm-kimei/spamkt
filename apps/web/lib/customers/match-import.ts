'use client';

import {
  CUSTOMER_IMPORT_ERROR_CODES,
  type CustomerMatchImport,
  type CustomerMatchOutcome,
  type CustomerMatchRows,
  type MatchRowDecision,
} from '@spamkt/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { API_BASE_URL, ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import {
  IMPORT_POLL_MS,
  importProblem,
  type ImportProblem,
  isImportFinished,
  saveXlsx,
  XLSX_MEDIA_TYPE,
} from './import';

// The id alone (no customer data): the result stays reachable after the dialog closes. Another
// account on the same device gets a 404 from the server.
const LAST_KEY = 'spamkt:last-match-import';
export function lastMatchImport(): string | null {
  try {
    return window.localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}
function rememberMatchImport(id: string): void {
  try {
    window.localStorage.setItem(LAST_KEY, id);
  } catch {
    // Storage may be blocked; the open dialog still shows the result.
  }
}

/** Fetches a binary answer with the session: the JSON API client rejects one. */
function useDownload<T>(target: (input: T) => { path: string; name: string }) {
  const session = useAuthSession();
  return useMutation({
    mutationFn: async (input: T) => {
      const { path, name } = target(input);
      await saveXlsx(await session.fetch(`${API_BASE_URL}/customers/match-imports/${path}`), name);
    },
  });
}
export const useMatchTemplate = () =>
  useDownload<void>(() => ({ path: 'template', name: 'mau-ghep-khach.xlsx' }));
export const useMatchDownload = (id: string) =>
  useDownload<CustomerMatchOutcome>((outcome) => ({
    path: `${id}/rows/download?outcome=${outcome}`,
    name: outcome === 'matched' ? 'khach-da-ghep.xlsx' : 'khach-chua-ghep.xlsx',
  }));

export function useMatchPreview() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (file: File): Promise<CustomerMatchImport> =>
      unwrap(
        session.api().POST('/customers/match-imports', {
          body: file as unknown as string,
          bodySerializer: (body) => body as never,
          headers: { 'Content-Type': XLSX_MEDIA_TYPE },
          params: {},
        }),
      ),
    onSuccess: ({ id }) => rememberMatchImport(id),
  });
}

export function useConfirmMatch() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string): Promise<CustomerMatchImport> =>
      unwrap(
        session.api().POST('/customers/match-imports/{id}/confirm', { params: { path: { id } } }),
      ),
    onSuccess: (data) => client.setQueryData(['customers', 'match-import', data.id], data),
  });
}

/** Phones are looked up two minutes apart. */
const LOOKUP_POLL_MS = 30_000;
export const isRefusal = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

export function useMatchStatus(id: string | null) {
  const session = useAuthSession();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['customers', 'match-import', id],
    enabled: id !== null,
    retry: false,
    queryFn: (): Promise<CustomerMatchImport> =>
      unwrap(
        session.api().GET('/customers/match-imports/{id}', { params: { path: { id: id ?? '' } } }),
      ),
    // A dropped connection keeps polling; a refusal (403, 404) ends it.
    refetchInterval: ({ state }) =>
      isRefusal(state.error)
        ? false
        : state.data?.status === 'running'
          ? IMPORT_POLL_MS
          : state.data?.segment?.lookupStatus === 'running'
            ? LOOKUP_POLL_MS
            : false,
  });
  const status = query.data?.status;
  // A segment list goes on after the file match: its rows change with these counts.
  const found = query.data?.applied;
  const waiting = query.data?.reasons.lookup_waiting;
  useEffect(() => {
    if (status === undefined || !isImportFinished(status)) return;
    void client.invalidateQueries({ queryKey: ['customers', 'list'] });
    void client.invalidateQueries({ queryKey: ['customers', 'match-rows', id] });
  }, [client, id, status, found, waiting]);
  return query;
}

/** `filter`: a reason of the unmatched list or an evidence kind of the matched one; '' is all. */
export function useMatchRows(id: string, outcome: CustomerMatchOutcome, filter: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: ['customers', 'match-rows', id, outcome, filter],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }): Promise<CustomerMatchRows> =>
      unwrap(
        session.api().GET('/customers/match-imports/{id}/rows', {
          params: {
            path: { id },
            query: {
              outcome,
              ...(filter === ''
                ? {}
                : ((outcome === 'matched' ? { matchedBy: filter } : { reason: filter }) as object)),
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Another person or the lookups settled the row first. */
export const matchProblem = (error: unknown): ImportProblem | 'rowChanged' =>
  error instanceof ApiError && error.code === CUSTOMER_IMPORT_ERROR_CODES.IMPORT_ROW_CHANGED
    ? 'rowChanged'
    : importProblem(error);

/** Settles one row that waits for a person. */
export function useDecideRow(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ row, body }: { row: number; body: MatchRowDecision }) =>
      unwrap(
        session.api().POST('/customers/match-imports/{id}/rows/{row}/decision', {
          params: { path: { id, row } },
          body,
        }),
      ) as Promise<CustomerMatchImport>,
    onSuccess: (data) => client.setQueryData(['customers', 'match-import', id], data),
    onSettled: () => client.invalidateQueries({ queryKey: ['customers', 'match-rows', id] }),
  });
}
