import { PORTAL_ERROR_CODES } from '@spamkt/shared';
import { ApiError, INVALID_RESPONSE } from '../portal/public';

export type BookingErrorKind =
  | 'needLogin'
  | 'slotTaken'
  | 'holdExpired'
  | 'tooManyPending'
  | 'unavailable'
  | 'notFound'
  | 'stepMismatch'
  | 'conflict'
  | 'rateLimited'
  | 'network'
  | 'server'
  | 'generic';

export function bookingErrorKind(error: unknown): BookingErrorKind {
  if (!(error instanceof ApiError)) return 'generic';
  const { status, code } = error;
  if (code === PORTAL_ERROR_CODES.HOLD_EXPIRED || status === 410) return 'holdExpired';
  if (status === 401) return 'needLogin';
  if (status === 404)
    return code === PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE ? 'unavailable' : 'notFound';
  if (status === 409) {
    if (code === PORTAL_ERROR_CODES.SLOT_TAKEN) return 'slotTaken';
    if (code === PORTAL_ERROR_CODES.TOO_MANY_PENDING) return 'tooManyPending';
    return 'conflict';
  }
  if (status === 422) {
    return code === PORTAL_ERROR_CODES.START_NOT_ON_STEP ? 'stepMismatch' : 'generic';
  }
  if (status === 429) return 'rateLimited';
  if (status === 0) return 'network';
  if (status >= 500 || code === INVALID_RESPONSE) return 'server';
  return 'generic';
}

export type BookingNoticeKey = `booking.notice.${Exclude<BookingErrorKind, 'unavailable'>}`;

/** The message key of a failure; a closed portal shows its own notice, so it has none. */
export function bookingNoticeKey(kind: BookingErrorKind): BookingNoticeKey | null {
  return kind === 'unavailable' ? null : (`booking.notice.${kind}` as BookingNoticeKey);
}
