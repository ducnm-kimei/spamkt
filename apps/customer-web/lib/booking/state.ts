import type { BookingErrorKind } from './errors';
import { isHoldExpired, vnDate } from './time';

export const NOTE_MAX = 500;

export interface BookingHold {
  startsAt: string;
  endsAt: string;
  expiresAt: string;
}

export interface BookingState {
  branchId: string | null;
  serviceId: string | null;
  date: string | null;
  startsAt: string | null;
  hold: BookingHold | null;
  key: string | null;
  note: string;
  done: boolean;
  notice: BookingErrorKind | null;
}

export interface BookingDraft {
  branchId?: string;
  serviceId?: string;
  startsAt?: string;
}

export type BookingAction =
  | { type: 'restore'; draft: BookingDraft; today?: string }
  | { type: 'branch'; id: string }
  | { type: 'service'; id: string | null; today?: string }
  | { type: 'date'; date: string }
  | { type: 'time'; startsAt: string }
  | { type: 'held'; hold: BookingHold; key: string }
  | { type: 'note'; note: string }
  | { type: 'failed'; kind: BookingErrorKind }
  | { type: 'submitted' }
  | { type: 'dismiss' };

export const initialBooking: BookingState = {
  branchId: null,
  serviceId: null,
  date: null,
  startsAt: null,
  hold: null,
  key: null,
  note: '',
  done: false,
  notice: null,
};

const NO_SLOT = { startsAt: null, hold: null, key: null } as const;

export function reduce(state: BookingState, action: BookingAction): BookingState {
  switch (action.type) {
    case 'restore': {
      const { branchId, serviceId, startsAt } = action.draft;
      const time =
        serviceId !== undefined && startsAt !== undefined && !Number.isNaN(Date.parse(startsAt))
          ? startsAt
          : null;
      return {
        ...initialBooking,
        branchId: branchId ?? null,
        serviceId: serviceId ?? null,
        startsAt: time,
        date:
          time !== null ? vnDate(time) : serviceId !== undefined ? (action.today ?? null) : null,
      };
    }
    case 'branch':
      if (action.id === state.branchId) return state;
      if (state.branchId === null) return { ...state, branchId: action.id };
      return {
        ...state,
        branchId: action.id,
        serviceId: null,
        date: null,
        ...NO_SLOT,
      };
    case 'service':
      if (action.id === state.serviceId) return state;
      return {
        ...state,
        serviceId: action.id,
        date: action.id === null ? state.date : (state.date ?? action.today ?? null),
        ...NO_SLOT,
      };
    case 'date':
      if (action.date === state.date) return state;
      return { ...state, date: action.date, ...NO_SLOT };
    case 'time':
      return { ...state, startsAt: action.startsAt, hold: null, key: null, notice: null };
    case 'held':
      return { ...state, hold: action.hold, key: action.key };
    case 'note':
      return { ...state, note: action.note };
    case 'failed':
      switch (action.kind) {
        case 'slotTaken':
        case 'holdExpired':
        case 'stepMismatch':
        case 'conflict':
          return { ...state, ...NO_SLOT, notice: action.kind };
        case 'notFound':
          return {
            ...state,
            branchId: null,
            serviceId: null,
            date: null,
            ...NO_SLOT,
            notice: 'notFound',
          };
        case 'needLogin':
          return { ...state, hold: null, key: null, notice: 'needLogin' };
        default:
          return { ...state, notice: action.kind };
      }
    case 'submitted':
      return { ...state, done: true, hold: null, key: null, note: '', notice: null };
    case 'dismiss':
      return { ...state, notice: null };
  }
}

export function currentStep(s: BookingState): 1 | 2 | 3 | 'done' {
  if (s.done) return 'done';
  if (s.branchId === null || s.serviceId === null) return 1;
  if (s.startsAt === null) return 2;
  return 3;
}

/** What survives a login round trip: the choice only, never note, hold or key. */
export function draftOf(s: BookingState): BookingDraft {
  const draft: BookingDraft = {};
  if (s.branchId !== null) draft.branchId = s.branchId;
  if (s.serviceId !== null) draft.serviceId = s.serviceId;
  if (s.startsAt !== null) draft.startsAt = s.startsAt;
  return draft;
}

export function canSubmit(s: BookingState, nowMs: number): boolean {
  return (
    s.hold !== null &&
    s.key !== null &&
    !isHoldExpired(s.hold.expiresAt, nowMs) &&
    s.note.length <= NOTE_MAX &&
    s.notice !== 'tooManyPending' &&
    !s.done
  );
}
