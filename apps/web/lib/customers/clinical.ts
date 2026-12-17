'use client';
// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the skin/health read. Loaded only while
// its tab is open, never kept (gcTime 0), never refetched behind the user (each read is an audit
// row) and removed from the cache when the tab closes. The cache is memory-only (query-provider).
import { CLINICAL_ERROR_CODES, DISPLAY_TIME_ZONE, type CustomerConsents } from '@spamkt/shared';
import type {
  ClinicalMetricsPut,
  ClinicalNoteCreate,
  ClinicalProfile,
  ClinicalProfilePatch,
  ClinicalVisibilityPut,
} from '@spamkt/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useEffect } from 'react';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { CONSENT_KEY } from '@/lib/customers/consents';

export const CLINICAL_KEY = (id: string) => ['customers', 'clinical', id] as const;

export const CLINICAL_QUERY_OPTIONS = {
  gcTime: 0,
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

export type ClinicalGate = 'no_permission' | 'loading' | 'no_consent' | 'ready';

/** Permission first (display only; the API checks again), then a consent in force. */
export function clinicalGate(
  me: Pick<Me, 'permissions'> | undefined,
  consents: Pick<CustomerConsents, 'effective'> | undefined,
): ClinicalGate {
  if (me === undefined) return 'loading';
  if (!can(me, 'customer.clinical.view')) return 'no_permission';
  if (consents === undefined) return 'loading';
  return consents.effective?.status === 'granted' ? 'ready' : 'no_consent';
}

/** `GET /customers/{id}/clinical`: one audited view per request; `enabled` false asks nothing. */
export function useCustomerClinical(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...CLINICAL_KEY(id), 'record'] as const,
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/clinical', { params: { path: { id } } })),
    enabled,
    ...CLINICAL_QUERY_OPTIONS,
  });
}

function forgetClinical(client: QueryClient, id: string) {
  void client.cancelQueries({ queryKey: CLINICAL_KEY(id) });
  client.removeQueries({ queryKey: CLINICAL_KEY(id) });
}

/**
 * Drops every skin/health query of the customer when the caller unmounts (tab left, page closed) and
 * whenever `keep` turns false (the gate left 'ready', e.g. a withdrawn consent seen on refetch), so a
 * consent granted again later reads (and audits) anew instead of showing the old record.
 */
export function useForgetClinical(id: string, keep = true) {
  const client = useQueryClient();
  useEffect(() => {
    if (!keep) forgetClinical(client, id);
  }, [client, id, keep]);
  useEffect(() => () => forgetClinical(client, id), [client, id]);
}

/** dd/MM/yyyy (or dd/MM) in Asia/Ho_Chi_Minh. */
export const clinicalDay = (iso: string, withYear = true) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    ...(withYear ? { year: 'numeric' } : {}),
  }).format(new Date(iso));

// S3-18j; US-CUS-09; brainstorm §3.12; invariants 2, 7, 8: the writes. Bodies never reach a toast
// or an error; mutations are not kept (gcTime 0); a write reads the record again (one audit row).
export const CLINICAL_FIELDS = ['skinCondition', 'allergies', 'contraindications'] as const;
export type ClinicalDraft = Record<(typeof CLINICAL_FIELDS)[number], string>;

/** The version read (0 without a profile) plus the fields changed after trimming (emptied =
 * `null`, cleared); `null` when nothing changed. */
export function clinicalProfilePatch(
  profile: Pick<ClinicalProfile, 'version' | keyof ClinicalDraft> | null,
  draft: ClinicalDraft,
): ClinicalProfilePatch | null {
  const body: ClinicalProfilePatch = { version: profile?.version ?? 0 };
  for (const field of CLINICAL_FIELDS) {
    const next = draft[field].trim();
    if (next !== (profile?.[field] ?? '')) body[field] = next === '' ? null : next;
  }
  return Object.keys(body).length > 1 ? body : null;
}

/** The consent is gone (409 CONSENT_REQUIRED from any skin/health call): the record leaves the
 * screen and the cache, and the consents are read again so the tab moves to "chưa đồng ý". */
export function useOnConsentGone(id: string) {
  const client = useQueryClient();
  return async (error: unknown) => {
    if (!(error instanceof ApiError)) return;
    if (error.code !== CLINICAL_ERROR_CODES.CONSENT_REQUIRED) return;
    forgetClinical(client, id);
    await client.invalidateQueries({ queryKey: CONSENT_KEY(id) });
  };
}

export function useClinicalWrite<T>(
  id: string,
  write: (body: T) => Promise<unknown>,
  options: { reloadOnConflict?: boolean } = {},
) {
  const client = useQueryClient();
  const onConsentGone = useOnConsentGone(id);
  // Every clinical query goes stale but only the record is read again: older note pages fold
  // away with their cursor rather than being read (and audited) again.
  const reloadRecord = async () => {
    await client.invalidateQueries({ queryKey: CLINICAL_KEY(id), refetchType: 'none' });
    await client.refetchQueries({ queryKey: [...CLINICAL_KEY(id), 'record'], type: 'active' });
  };
  return useMutation({
    mutationFn: write,
    gcTime: 0,
    onSuccess: reloadRecord,
    onError: async (error: unknown) => {
      await onConsentGone(error);
      // Opt-in: someone else changed it first, read the record once so the next save sends its version.
      if (
        options.reloadOnConflict &&
        error instanceof ApiError &&
        error.code === 'VERSION_CONFLICT'
      )
        await reloadRecord();
    },
  });
}
export function useUpdateClinicalProfile(id: string) {
  const session = useAuthSession();
  return useClinicalWrite(id, (body: ClinicalProfilePatch) =>
    unwrap(
      session.api().PATCH('/customers/{id}/clinical/profile', { params: { path: { id } }, body }),
    ),
  );
}
export function useAddClinicalNote(id: string) {
  const session = useAuthSession();
  return useClinicalWrite(id, (body: ClinicalNoteCreate) =>
    unwrap(
      session.api().POST('/customers/{id}/clinical/notes', { params: { path: { id } }, body }),
    ),
  );
}

/** Older notes from `cursor` (the record's `notesNextCursor`), passed only after "Tải thêm";
 * `null` asks nothing. Each page is one audited view. */
export function useOlderClinicalNotes(id: string, cursor: string | null) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...CLINICAL_KEY(id), 'notes', cursor] as const,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/clinical/notes', {
          params: { path: { id }, query: { cursor: pageParam } },
        }),
      ),
    initialPageParam: cursor ?? '',
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: cursor !== null,
    ...CLINICAL_QUERY_OPTIONS,
  });
}

/** S13-03c: one started session's metrics (PUT; optimistic `version`, 0 = first save). */
export function useSaveSessionMetrics(id: string) {
  const session = useAuthSession();
  return useClinicalWrite(
    id,
    ({ appointmentId, ...body }: ClinicalMetricsPut & { appointmentId: string }) =>
      unwrap(
        session.api().PUT('/customers/{id}/clinical/sessions/{appointmentId}/metrics', {
          params: { path: { id, appointmentId } },
          body,
        }),
      ),
    { reloadOnConflict: true },
  );
}
/** S13-03c: whether a note or a photo shows to the customer in their app. */
export function useSetClinicalVisibility(id: string) {
  const session = useAuthSession();
  return useClinicalWrite(
    id,
    (body: ClinicalVisibilityPut) =>
      unwrap(
        session
          .api()
          .PUT('/customers/{id}/clinical/visibility', { body, params: { path: { id } } }),
      ),
    { reloadOnConflict: true },
  );
}

export type ClinicalWriteProblem = 'conflict' | 'noConsent' | 'notStarted' | 'forbidden' | 'failed';
/** The sentence of a failed write, never the text sent. */
export function clinicalWriteProblem(error: unknown): ClinicalWriteProblem {
  if (!(error instanceof ApiError)) return 'failed';
  if (error.code === 'VERSION_CONFLICT') return 'conflict';
  if (error.code === 'CONSENT_REQUIRED') return 'noConsent';
  if (error.code === CLINICAL_ERROR_CODES.SESSION_NOT_STARTED) return 'notStarted';
  return error.status === 403 || error.status === 404 ? 'forbidden' : 'failed';
}
