import {
  SHIFT_ERROR_CODES,
  SHIFT_REQUEST_ERROR_CODES,
  SHIFT_SWAP_ERROR_CODES,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';

export type TimeOffItem = components['schemas']['TimeOffItemDto'];
export type SwapItem = components['schemas']['SwapItemDto'];
export type RequestStatus = TimeOffItem['status'];
type TimeOffBody = components['schemas']['CreateTimeOffDto'];
type SwapBody = components['schemas']['CreateShiftSwapDto'];

export const TIME_OFF_PATH = '/branches/{branchId}/time-off';
export const TIME_OFF_CANCEL_PATH = '/branches/{branchId}/time-off/{id}/cancel';
export const SWAPS_PATH = '/branches/{branchId}/shift-swaps';
export const SWAP_CANCEL_PATH = '/branches/{branchId}/shift-swaps/{id}/cancel';
export const SHIFTS_PATH = '/branches/{branchId}/shifts';
export const TEMPLATES_PATH = '/branches/{branchId}/shift-templates';
export const REASON_MAX = 500;
const DAY_MS = 86_400_000;
const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + DAY_MS * days).toISOString().slice(0, 10);

// Display helper only: the API checks the permission and its scope on every request.
// `me.branches` are the user's own branches, so an own/assigned scope (a technician's
// `shift.register: own`) covers each of them; the API decides per request.
export function requestBranches(me: Pick<Me, 'permissions' | 'branches'>) {
  const scopes = [me.permissions['shift.register'], me.permissions['shift.manage']];
  return me.branches.filter((branch) =>
    scopes.some(
      (scope) =>
        scope && (scope.all || scope.own || scope.assigned || scope.branchIds.includes(branch.id)),
    ),
  );
}

/** The API list holds everyone's requests for a manager; this screen shows the user's own. */
export const ownRequests = <T extends { userId: string }>(
  items: readonly T[] | undefined,
  userId: string,
): T[] => (items ?? []).filter((item) => item.userId === userId);

/** List window: `from` today, `to` 61 days later (the API allows at most 62 days). */
export const windowOf = (today: string) => ({ from: today, to: addDays(today, 61) });
export const swapSourceWindow = (today: string) => ({ from: today, to: addDays(today, 13) });

export interface TimeOffDraft {
  period: 'all-day' | 'morning' | 'afternoon' | 'custom';
  fromDate: string;
  toDate: string;
  date: string;
  startTime: string;
  endTime: string;
  reason: string;
}
export const emptyTimeOffDraft = (today: string): TimeOffDraft => ({
  period: 'all-day',
  fromDate: today,
  toDate: today,
  date: today,
  startTime: '13:00',
  endTime: '17:00',
  reason: '',
});

const HCM_OFFSET_MS = 7 * 3_600_000;
const GRACE_MS = 120_000;
const localIso = (ms: number): string =>
  `${new Date(ms + HCM_OFFSET_MS).toISOString().slice(0, 19)}+07:00`;

/** The API refuses a partial-day request that starts in the past, so a session already under way starts at the next minute. */
const clampStart = (startIso: string, nowMs: number): string => {
  const floor = Math.ceil((nowMs + GRACE_MS) / 60_000) * 60_000;
  if (startIso.slice(0, 10) !== localIso(nowMs).slice(0, 10)) return startIso;
  return Date.parse(startIso) < floor ? localIso(floor) : startIso;
};

export function buildTimeOffBody(draft: TimeOffDraft, nowMs: number = Date.now()): TimeOffBody {
  const reason = draft.reason.trim();
  const extra = reason ? { reason } : {};
  if (draft.period === 'all-day')
    return { allDay: true, fromDate: draft.fromDate, toDate: draft.toDate, ...extra };
  let startTime = draft.startTime;
  let endTime = draft.endTime;
  let endDate = draft.date;
  if (draft.period === 'morning') {
    startTime = '00:00';
    endTime = '12:00';
  } else if (draft.period === 'afternoon') {
    startTime = '12:00';
    endTime = '00:00';
    endDate = addDays(draft.date, 1);
  }
  return {
    allDay: false,
    startsAt:
      draft.period === 'custom'
        ? `${draft.date}T${startTime}:00+07:00`
        : clampStart(`${draft.date}T${startTime}:00+07:00`, nowMs),
    endsAt: `${endDate}T${endTime}:00+07:00`,
    ...extra,
  };
}

export type DraftErrorKey = 'range' | 'date' | 'time' | 'past' | 'reason';
export function draftError(
  draft: TimeOffDraft,
  today: string,
  nowMs: number = Date.now(),
): DraftErrorKey | null {
  if ([...draft.reason.trim()].length > REASON_MAX) return 'reason';
  if (draft.period === 'all-day') {
    if (!draft.fromDate || !draft.toDate || draft.toDate < draft.fromDate) return 'range';
    return draft.fromDate < today ? 'past' : null;
  }
  if (!draft.date) return 'date';
  if (
    draft.period === 'custom' &&
    (!draft.startTime || !draft.endTime || draft.endTime <= draft.startTime)
  )
    return 'time';
  if (draft.date < today) return 'past';
  if (draft.period === 'morning' || draft.period === 'afternoon') {
    const body = buildTimeOffBody(draft, nowMs);
    if (!body.allDay && Date.parse(body.startsAt ?? '') >= Date.parse(body.endsAt ?? ''))
      return 'past';
  }
  return null;
}

export interface SwapDraft {
  sourceWorkDate: string;
  targetWorkDate: string;
  targetTemplateId: string;
  reason: string;
}
export const buildSwapBody = (draft: SwapDraft): SwapBody => {
  const reason = draft.reason.trim();
  return {
    sourceWorkDate: draft.sourceWorkDate,
    targetWorkDate: draft.targetWorkDate,
    targetTemplateId: draft.targetTemplateId,
    ...(reason ? { reason } : {}),
  };
};
export type SwapErrorKey = 'source' | 'target' | 'template' | 'past' | 'reason';
export function swapDraftError(draft: SwapDraft, today: string): SwapErrorKey | null {
  if (!draft.sourceWorkDate) return 'source';
  if (!draft.targetWorkDate) return 'target';
  if (draft.targetWorkDate < today) return 'past';
  if (!draft.targetTemplateId) return 'template';
  return [...draft.reason.trim()].length > REASON_MAX ? 'reason' : null;
}

export type RequestErrorKey =
  | 'swapOverlap'
  | 'overlap'
  | 'past'
  | 'swapPending'
  | 'sourceEmpty'
  | 'templateArchived'
  | 'conflict'
  | 'stale'
  | 'forbidden'
  | 'gone'
  | 'invalid'
  | 'generic';
export function errorKeyOf(error: unknown): RequestErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case SHIFT_REQUEST_ERROR_CODES.TIME_OFF_OVERLAP:
      return 'overlap';
    case SHIFT_REQUEST_ERROR_CODES.TIME_OFF_IN_PAST:
    case SHIFT_REQUEST_ERROR_CODES.SWAP_DATE_IN_PAST:
      return 'past';
    case SHIFT_REQUEST_ERROR_CODES.SWAP_ALREADY_PENDING:
      return 'swapPending';
    case SHIFT_SWAP_ERROR_CODES.SWAP_SOURCE_EMPTY:
      return 'sourceEmpty';
    case SHIFT_ERROR_CODES.SHIFT_OVERLAP:
      return 'swapOverlap';
    case SHIFT_ERROR_CODES.TEMPLATE_ARCHIVED:
      return 'templateArchived';
    case SHIFT_REQUEST_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case SHIFT_REQUEST_ERROR_CODES.INVALID_TRANSITION:
      return 'stale';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  if (error.status === 400) return 'invalid';
  return 'generic';
}

// The reason text never goes in a key. Keys carry the user, so one user's list is never another's.
const listKey = (userId: string, branchId: string) => ['shift-requests', userId, branchId] as const;

export function useRequestLists(userId: string, branchId: string, today: string) {
  const session = useAuthSession();
  const params = { path: { branchId }, query: windowOf(today) };
  const timeOff = useQuery({
    queryKey: [...listKey(userId, branchId), 'time-off', today],
    queryFn: ({ signal }) => unwrap(session.api().GET(TIME_OFF_PATH, { params, signal })),
  });
  const swaps = useQuery({
    queryKey: [...listKey(userId, branchId), 'swaps', today],
    queryFn: ({ signal }) => unwrap(session.api().GET(SWAPS_PATH, { params, signal })),
  });
  return { timeOff, swaps };
}

export function useSwapOptions(userId: string, branchId: string, today: string) {
  const session = useAuthSession();
  const path = { branchId };
  const shifts = useQuery({
    queryKey: [...listKey(userId, branchId), 'own-shifts', today],
    queryFn: ({ signal }) =>
      unwrap(
        session
          .api()
          .GET(SHIFTS_PATH, { params: { path, query: swapSourceWindow(today) }, signal }),
      ),
  });
  const templates = useQuery({
    queryKey: [...listKey(userId, branchId), 'templates'],
    queryFn: ({ signal }) =>
      unwrap(session.api().GET(TEMPLATES_PATH, { params: { path }, signal })),
  });
  return { shifts, templates };
}

type CancelVars = { kind: 'time-off' | 'swap'; id: string; version: number };

export function useRequestMutations(userId: string, branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  const path = { branchId };
  const refresh = () => client.invalidateQueries({ queryKey: listKey(userId, branchId) });
  // A stale version or state means the list is out of date: reload it before the next try.
  const onError = (error: unknown) => {
    const key = errorKeyOf(error);
    if (key === 'conflict' || key === 'stale') void refresh();
  };
  const createTimeOff = useMutation({
    mutationFn: (body: TimeOffBody) =>
      unwrap(session.api().POST(TIME_OFF_PATH, { params: { path }, body })),
    onSuccess: refresh,
    onError,
  });
  const createSwap = useMutation({
    mutationFn: (body: SwapBody) =>
      unwrap(session.api().POST(SWAPS_PATH, { params: { path }, body })),
    onSuccess: refresh,
    onError,
  });
  const cancel = useMutation<unknown, Error, CancelVars>({
    mutationFn: ({ kind, id, version }) =>
      kind === 'time-off'
        ? unwrap(
            session.api().POST(TIME_OFF_CANCEL_PATH, {
              params: { path: { branchId, id } },
              body: { version },
            }),
          )
        : unwrap(
            session
              .api()
              .POST(SWAP_CANCEL_PATH, { params: { path: { branchId, id } }, body: { version } }),
          ),
    onSuccess: refresh,
    onError,
  });
  return { createTimeOff, createSwap, cancel, refresh };
}

export const DECISION_REASON_MAX = 200;
export const AFFECTED_SHOWN = 10;
export type RequestKind = 'time-off' | 'swap';
export type PendingRow =
  | { kind: 'time-off'; sortDate: string; item: TimeOffItem }
  | { kind: 'swap'; sortDate: string; item: SwapItem };

/** Pending requests of other people, time-off and swaps merged, earliest start first. */
export function decidable(
  timeOff: readonly TimeOffItem[] | undefined,
  swaps: readonly SwapItem[] | undefined,
  meId: string,
): PendingRow[] {
  const rows: PendingRow[] = [
    ...(timeOff ?? [])
      .filter((i) => i.status === 'pending' && i.userId !== meId)
      .map((item) => ({ kind: 'time-off' as const, sortDate: item.startsAt, item })),
    ...(swaps ?? [])
      .filter((i) => i.status === 'pending' && i.userId !== meId)
      .map((item) => ({ kind: 'swap' as const, sortDate: item.sourceWorkDate, item })),
  ];
  return rows.sort((a, b) => a.sortDate.localeCompare(b.sortDate));
}

/** Trimmed reject reason, or null when empty or over the limit (counted by code point). */
export function rejectReason(raw: string): string | null {
  const reason = raw.trim();
  const length = [...reason].length;
  return length >= 1 && length <= DECISION_REASON_MAX ? reason : null;
}

export const nameOf = (names: ReadonlyMap<string, string>, userId: string, fallback: string) =>
  names.get(userId) ?? fallback;

export type DecisionErrorKey =
  'conflict' | 'stale' | 'swapOverlap' | 'forbidden' | 'gone' | 'generic';
export function decisionErrorKey(error: unknown): DecisionErrorKey {
  const key = errorKeyOf(error);
  return key === 'conflict' ||
    key === 'stale' ||
    key === 'swapOverlap' ||
    key === 'forbidden' ||
    key === 'gone'
    ? key
    : 'generic';
}

export function useRosterNames(branchId: string, today: string) {
  const session = useAuthSession();
  const query = useQuery({
    queryKey: ['shift-requests', 'roster', branchId, today],
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET(SHIFTS_PATH, {
          params: { path: { branchId }, query: swapSourceWindow(today) },
          signal,
        }),
      ),
  });
  const names = new Map<string, string>();
  for (const p of query.data?.performers ?? []) names.set(p.userId, p.displayName);
  return names;
}

export function useTemplateNames(branchId: string) {
  const session = useAuthSession();
  const query = useQuery({
    queryKey: ['shift-requests', 'templates', branchId],
    queryFn: ({ signal }) =>
      unwrap(session.api().GET(TEMPLATES_PATH, { params: { path: { branchId } }, signal })),
  });
  return new Map((query.data?.items ?? []).map((t) => [t.id, t.name] as const));
}

export interface RequestDetail {
  affectedAppointmentIds: string[];
  affectedCount?: number;
  request: { id: string; version: number };
}
const DETAIL_KEY = (branchId: string, kind: RequestKind, id: string) =>
  ['shift-requests', 'detail', branchId, kind, id] as const;

export function useRequestDetail(branchId: string, kind: RequestKind, id: string | null) {
  const session = useAuthSession();
  return useQuery<RequestDetail>({
    queryKey: DETAIL_KEY(branchId, kind, id ?? ''),
    enabled: id !== null,
    retry: false,
    queryFn: ({ signal }) => {
      const params = { path: { branchId, id: id ?? '' } };
      return kind === 'time-off'
        ? unwrap(session.api().GET('/branches/{branchId}/time-off/{id}', { params, signal }))
        : unwrap(session.api().GET('/branches/{branchId}/shift-swaps/{id}', { params, signal }));
    },
  });
}

export type DecideVars =
  | { kind: RequestKind; id: string; action: 'approve'; version: number }
  | { kind: RequestKind; id: string; action: 'reject'; version: number; reason: string };

export function useDecide(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['shift-requests'] });
  const mutation = useMutation<unknown, Error, DecideVars>({
    mutationFn: (v) => {
      const params = { path: { branchId, id: v.id } };
      const api = session.api();
      if (v.kind === 'time-off')
        return v.action === 'approve'
          ? unwrap(
              api.POST('/branches/{branchId}/time-off/{id}/approve', {
                params,
                body: { version: v.version },
              }),
            )
          : unwrap(
              api.POST('/branches/{branchId}/time-off/{id}/reject', {
                params,
                body: { version: v.version, reason: v.reason },
              }),
            );
      return v.action === 'approve'
        ? unwrap(
            api.POST('/branches/{branchId}/shift-swaps/{id}/approve', {
              params,
              body: { version: v.version },
            }),
          )
        : unwrap(
            api.POST('/branches/{branchId}/shift-swaps/{id}/reject', {
              params,
              body: { version: v.version, reason: v.reason },
            }),
          );
    },
    onSuccess: refresh,
    onError: (error) => {
      const key = decisionErrorKey(error);
      if (key === 'conflict' || key === 'stale' || key === 'gone') void refresh();
    },
  });
  return { mutation, refresh };
}
