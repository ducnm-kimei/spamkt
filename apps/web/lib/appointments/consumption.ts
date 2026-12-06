'use client';
// S8-17b2: data hooks for recording the materials used on one appointment. Every request is gated
// by the pure rules of consumption-model.ts so a user never sends a request they are not allowed to
// make: consume-only availability and options for inventory.consume, the deduction status for
// branch/all readers or consume-eligible performers (independently). Cached answers are hidden as
// soon as access is lost (401/403/404, revocation through /me) and the POST carries a frozen body
// with one Idempotency-Key per uncertain attempt. No balances, costs or customer details.
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConsumptionDeduction, ConsumptionOptions } from '@spamkt/shared';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, ME_QUERY_KEY, useMe, type Me } from '@/lib/auth/use-me';
import {
  canConsumeAppointment,
  canReadDeduction,
  mergeConsumptionLots,
  prepareIntent,
  settleIntent,
  type AttemptOutcome,
  type ConsumptionAppointmentRef,
  type ConsumptionIntent,
  type ConsumptionRequestBody,
  type ConsumptionViewer,
  type ExtraMaterial,
} from './consumption-model';

export const CONSUMPTION_KEY = ['appointment-consumption'] as const;
export const EXTRA_PAGE_LIMIT = 20;
/** Upper bound of extra-material pages one search may load (bounded search). */
export const EXTRA_MAX_PAGES = 5;

const SCOPED_PERMISSIONS = ['inventory.consume', 'inventory.view', 'inventory.manage'] as const;

/** Stable text of the scopes that decide consumption access: part of every query key. */
export function consumptionScopeKey(viewer: ConsumptionViewer): string {
  return SCOPED_PERMISSIONS.map((p) => {
    const s = viewer.permissions[p];
    if (!s) return `${p}=-`;
    const branches = s.branchIds.map((id) => id.toLowerCase()).sort();
    return `${p}=${s.all ? 'A' : ''}${s.assigned ? 'S' : ''}${s.own ? 'O' : ''}[${branches.join(',')}]`;
  }).join(';');
}

const userKey = (viewer: ConsumptionViewer) => viewer.userId?.toLowerCase() ?? '-';
const apptKey = (appointment: ConsumptionAppointmentRef) => [
  appointment.id.toLowerCase(),
  appointment.status,
];

export const consumptionKeys = {
  user: (viewer: ConsumptionViewer) => [...CONSUMPTION_KEY, userKey(viewer)] as const,
  availability: (viewer: ConsumptionViewer) =>
    [...CONSUMPTION_KEY, userKey(viewer), consumptionScopeKey(viewer), 'availability'] as const,
  deduction: (viewer: ConsumptionViewer, appointment: ConsumptionAppointmentRef) =>
    [
      ...CONSUMPTION_KEY,
      userKey(viewer),
      consumptionScopeKey(viewer),
      'deduction',
      ...apptKey(appointment),
    ] as const,
  options: (viewer: ConsumptionViewer, appointment: ConsumptionAppointmentRef) =>
    [
      ...CONSUMPTION_KEY,
      userKey(viewer),
      consumptionScopeKey(viewer),
      'options',
      ...apptKey(appointment),
    ] as const,
  extras: (viewer: ConsumptionViewer, appointment: ConsumptionAppointmentRef, q: string) =>
    [
      ...CONSUMPTION_KEY,
      userKey(viewer),
      consumptionScopeKey(viewer),
      'extras',
      ...apptKey(appointment),
      q,
    ] as const,
};

/** 401/403/404 (and a consume-only read outside service) mean: no access, show nothing. */
export function isAccessError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.code === 'APPOINTMENT_NOT_IN_SERVICE')
  );
}

export function viewerFromMe(me: Pick<Me, 'permissions' | 'user'> | undefined): ConsumptionViewer {
  return { userId: me?.user.id ?? null, permissions: me?.permissions ?? {} };
}

type ConsumptionRead = 'availability' | 'deduction' | 'options' | 'extras';
/** Every key is [CONSUMPTION_KEY, user, scopes, kind, appointmentId?, status?, search?]. */
const KIND_INDEX = 3;
const matches = (key: readonly unknown[], appointmentId?: string, kind?: ConsumptionRead) =>
  (appointmentId === undefined || key[KIND_INDEX + 1] === appointmentId.toLowerCase()) &&
  (kind === undefined || key[KIND_INDEX] === kind);

/** Drops cached consumption answers (one appointment and/or one kind of read, or all). */
export function hideConsumptionCache(
  client: QueryClient,
  appointmentId?: string,
  kind?: ConsumptionRead,
) {
  client.removeQueries({
    queryKey: CONSUMPTION_KEY,
    predicate: (query) => matches(query.queryKey, appointmentId, kind),
  });
}

/** What a read resolves to when the server refuses access: the cached answer is replaced by it. */
export const DENIED = Object.freeze({ denied: true as const });
export type Denied = typeof DENIED;
const isDenied = (value: unknown): value is Denied =>
  typeof value === 'object' && value !== null && 'denied' in value;

/** Overwrites every cached answer of one appointment with DENIED, without refetching. */
export function denyConsumptionCache(client: QueryClient, appointmentId: string) {
  const queries = client.getQueryCache().findAll({
    queryKey: CONSUMPTION_KEY,
    predicate: (query) => matches(query.queryKey, appointmentId),
  });
  for (const { queryKey } of queries)
    client.setQueryData(
      queryKey,
      // Infinite queries keep their { pages, pageParams } shape.
      queryKey[KIND_INDEX] === 'extras' ? { pages: [DENIED], pageParams: [undefined] } : DENIED,
    );
}

/**
 * Runs one read; on 401/403/404 the previous answer is overwritten with DENIED (React Query keeps
 * old data on error, which would leak a stale answer) and /me is read again so a revocation
 * propagates to every other gate.
 */
async function guardedRead<T>(client: QueryClient, read: () => Promise<T>): Promise<T | Denied> {
  try {
    return await read();
  } catch (error) {
    if (!isAccessError(error)) throw error;
    void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    return DENIED;
  }
}

export type GatedQuery<T> = {
  data: T | undefined;
  /** idle = not allowed or not asked; denied = the server refused (nothing shown). */
  status: 'idle' | 'loading' | 'ready' | 'denied' | 'error';
  error: unknown;
  refetch: () => void;
};

function gate<T>(
  allowed: boolean,
  query: {
    data: T | Denied | undefined;
    error: unknown;
    isPending: boolean;
    isError: boolean;
    refetch: () => unknown;
  },
): GatedQuery<T> {
  const refetch = () => void query.refetch();
  if (!allowed) return { data: undefined, status: 'idle', error: null, refetch };
  if (isDenied(query.data)) return { data: undefined, status: 'denied', error: null, refetch };
  if (query.data !== undefined) return { data: query.data, status: 'ready', error: null, refetch };
  if (query.isError) return { data: undefined, status: 'error', error: query.error, refetch };
  return { data: undefined, status: 'loading', error: null, refetch };
}

/**
 * Drops the cache of reads the user may no longer make (revocation, status change, plan off).
 * Only disabled queries are removed, so nothing refetches; `target` null means "no appointment".
 */
function useForgetWhenNotAllowed(
  allowed: boolean,
  target: string | null | 'all',
  kind: ConsumptionRead,
) {
  const client = useQueryClient();
  useEffect(() => {
    if (allowed || target === null) return;
    hideConsumptionCache(client, target === 'all' ? undefined : target, kind);
  }, [client, allowed, target, kind]);
}

/** The signed-in viewer plus both independent access answers for one appointment. */
export function useConsumptionAccess(appointment: ConsumptionAppointmentRef | null) {
  const me = useMe();
  const viewer = useMemo(() => viewerFromMe(me.data), [me.data]);
  const hasConsumeGrant = me.data !== undefined && can(me.data, 'inventory.consume');
  return {
    viewer,
    hasConsumeGrant,
    canConsume: appointment !== null && canConsumeAppointment(viewer, appointment),
    canReadDeduction: appointment !== null && canReadDeduction(viewer, appointment),
  };
}

/** GET /inventory/appointments/availability: only for holders of inventory.consume. */
export function useConsumptionAvailability(
  viewer: ConsumptionViewer,
  hasConsumeGrant: boolean,
): GatedQuery<{ enabled: true }> {
  const session = useAuthSession();
  const client = useQueryClient();
  const allowed = hasConsumeGrant && typeof viewer.userId === 'string';
  const query = useQuery({
    queryKey: consumptionKeys.availability(viewer),
    enabled: allowed,
    retry: false,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      guardedRead(
        client,
        () =>
          unwrap(session.api().GET('/inventory/appointments/availability', { signal })) as Promise<{
            enabled: true;
          }>,
      ),
  });
  useForgetWhenNotAllowed(allowed, 'all', 'availability');
  return gate(allowed, query);
}

/** GET …/deduction: branch/all readers or the consume-eligible user, decided independently. */
export function useAppointmentDeduction(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef | null,
): GatedQuery<ConsumptionDeduction> {
  const session = useAuthSession();
  const client = useQueryClient();
  const allowed = appointment !== null && canReadDeduction(viewer, appointment);
  const query = useQuery({
    queryKey: appointment
      ? consumptionKeys.deduction(viewer, appointment)
      : [...CONSUMPTION_KEY, 'deduction', 'none'],
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      guardedRead(
        client,
        () =>
          unwrap(
            session.api().GET('/inventory/appointments/{appointmentId}/deduction', {
              params: { path: { appointmentId: appointment!.id } },
              signal,
            }),
          ) as Promise<ConsumptionDeduction>,
      ),
  });
  useForgetWhenNotAllowed(allowed, appointment?.id ?? null, 'deduction');
  return gate(allowed, query);
}

/** GET …/consumption-options (recipe, warehouses, lots): consume-eligible and plan enabled only. */
export function useConsumptionOptions(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef | null,
  { available, open }: { available: boolean; open: boolean },
): GatedQuery<ConsumptionOptions> {
  const session = useAuthSession();
  const client = useQueryClient();
  const eligible = appointment !== null && canConsumeAppointment(viewer, appointment);
  const allowed = open && available && eligible;
  const query = useQuery({
    queryKey: appointment
      ? consumptionKeys.options(viewer, appointment)
      : [...CONSUMPTION_KEY, 'options', 'none'],
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      guardedRead(
        client,
        () =>
          unwrap(
            session.api().GET('/inventory/appointments/{appointmentId}/consumption-options', {
              params: { path: { appointmentId: appointment!.id } },
              signal,
            }),
          ) as Promise<ConsumptionOptions>,
      ),
  });
  useForgetWhenNotAllowed(available && eligible, appointment?.id ?? null, 'options');
  return gate(allowed, query);
}

export type ExtraSearch = {
  items: ExtraMaterial[];
  lots: ConsumptionOptions['lots'];
  status: GatedQuery<unknown>['status'];
  hasMore: boolean;
  loadMore: () => void;
  isLoadingMore: boolean;
};

/**
 * Bounded search of extra materials (broad consume scopes only: restrictedToNorm false). Pages
 * stop at EXTRA_MAX_PAGES; the caller merges them with mergeExtraMaterials to drop duplicates and
 * materials already in the recipe.
 */
export function useConsumptionExtras(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef | null,
  { q, enabled }: { q: string; enabled: boolean },
): ExtraSearch {
  const session = useAuthSession();
  const client = useQueryClient();
  const search = q.trim();
  const eligible = appointment !== null && canConsumeAppointment(viewer, appointment);
  const allowed = enabled && eligible;
  const query = useInfiniteQuery({
    queryKey: appointment
      ? consumptionKeys.extras(viewer, appointment, search)
      : [...CONSUMPTION_KEY, 'extras', 'none'],
    enabled: allowed,
    retry: false,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ConsumptionOptions | Denied, pages) =>
      !isDenied(last) && pages.length < EXTRA_MAX_PAGES
        ? (last.extraMaterials?.nextCursor ?? undefined)
        : undefined,
    queryFn: ({ signal, pageParam }) =>
      guardedRead(
        client,
        () =>
          unwrap(
            session.api().GET('/inventory/appointments/{appointmentId}/consumption-options', {
              params: {
                path: { appointmentId: appointment!.id },
                query: {
                  includeExtra: true,
                  limit: EXTRA_PAGE_LIMIT,
                  ...(search === '' ? {} : { q: search }),
                  ...(pageParam === undefined ? {} : { cursor: pageParam }),
                },
              },
              signal,
            }),
          ) as Promise<ConsumptionOptions>,
      ),
  });
  useForgetWhenNotAllowed(eligible, appointment?.id ?? null, 'extras');
  const pages = isDenied(query.data) ? [] : (query.data?.pages ?? []);
  const denied = isDenied(query.data) || pages.some(isDenied);
  const gated = gate<(ConsumptionOptions | Denied)[]>(allowed, {
    ...query,
    data: denied ? DENIED : query.data === undefined ? undefined : pages,
  });
  return {
    items: gated.data
      ? gated.data.flatMap((p) => (isDenied(p) ? [] : (p.extraMaterials?.items ?? [])))
      : [],
    lots: mergeConsumptionLots(...(gated.data?.map((p) => (isDenied(p) ? [] : p.lots)) ?? [])),
    status: gated.status,
    hasMore: gated.status === 'ready' && query.hasNextPage,
    loadMore: () => {
      if (gated.status === 'ready' && query.hasNextPage && !query.isFetchingNextPage)
        void query.fetchNextPage();
    },
    isLoadingMore: query.isFetchingNextPage,
  };
}

export type SubmitResult =
  | { kind: 'completed'; data: unknown }
  | { kind: Exclude<AttemptOutcome, 'completed' | 'pending'>; error: unknown }
  | { kind: 'busy' | 'denied' | 'keyReusedBlocked' };

const randomKey = () => crypto.randomUUID();

/**
 * POST …/consumption with Idempotency-Key. A synchronous ref blocks a second submit before React
 * re-renders; the frozen intent keeps the exact body and key for an unchanged retry.
 */
export function useRecordConsumption(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef | null,
  makeKey: () => string = randomKey,
) {
  const session = useAuthSession();
  const client = useQueryClient();
  const inFlight = useRef(false);
  const intentRef = useRef<ConsumptionIntent | null>(null);
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<AttemptOutcome | null>(null);

  const submit = useCallback(
    async (
      body: ConsumptionRequestBody,
      opts: { acknowledgeKeyReuse?: boolean } = {},
    ): Promise<SubmitResult> => {
      if (inFlight.current) return { kind: 'busy' };
      if (appointment === null || !canConsumeAppointment(viewer, appointment))
        return { kind: 'denied' };
      const prepared = prepareIntent(intentRef.current, body, makeKey, opts);
      if (!prepared.ok) return { kind: 'keyReusedBlocked' };
      inFlight.current = true;
      const intent = prepared.intent;
      intentRef.current = intent;
      setPending(true);
      setOutcome('pending');
      try {
        const data = await unwrap(
          session.api().POST('/inventory/appointments/{appointmentId}/consumption', {
            params: {
              path: { appointmentId: appointment.id },
              header: { 'Idempotency-Key': intent.key },
            },
            body: intent.body as ConsumptionRequestBody,
          }),
        );
        intentRef.current = settleIntent(intent, null);
        setOutcome('completed');
        await Promise.all([
          client.invalidateQueries({ queryKey: ME_QUERY_KEY }),
          client.invalidateQueries({ queryKey: ['appointments'] }),
          client.invalidateQueries({ queryKey: ['my-day'] }),
          client.invalidateQueries({ queryKey: CONSUMPTION_KEY }),
        ]);
        return { kind: 'completed', data };
      } catch (error) {
        const settled = settleIntent(intent, error);
        intentRef.current = settled;
        setOutcome(settled.outcome);
        if (isAccessError(error)) {
          denyConsumptionCache(client, appointment.id);
          void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
          void client.invalidateQueries({ queryKey: ['appointments'] });
          void client.invalidateQueries({ queryKey: ['my-day'] });
        }
        return {
          kind: settled.outcome as Exclude<AttemptOutcome, 'completed' | 'pending'>,
          error,
        };
      } finally {
        inFlight.current = false;
        setPending(false);
      }
    },
    [appointment, client, makeKey, session, viewer],
  );

  /** Forgets the intent (dialog closed after success, or the user started over). */
  const reset = useCallback(() => {
    if (inFlight.current) return;
    intentRef.current = null;
    setOutcome(null);
  }, []);

  return { submit, reset, pending, outcome, intent: () => intentRef.current };
}
