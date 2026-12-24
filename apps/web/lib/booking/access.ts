// Display helpers only: the API checks booking.settings and its scope on every request.
import { BOOKING_CONFIG_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';

export const bookingScope = (me: Me) => me.permissions['booking.settings'];
export const isBookingAll = (me: Me) => bookingScope(me)?.all === true;
export function bookingBranches(me: Me) {
  const scope = bookingScope(me);
  return me.branches.filter(
    (branch) => scope && (scope.all || scope.branchIds.includes(branch.id)),
  );
}

export const BOOKING_KEYS = { all: ['settings', 'booking'] as const };

export type BookingErrorKey =
  | 'conflict'
  | 'nameTaken'
  | 'limit'
  | 'inUse'
  | 'serviceArchived'
  | 'imageInvalid'
  | 'imageNotUploaded'
  | 'hoursOverlap'
  | 'notQualified'
  | 'notEligible'
  | 'consentRequired'
  | 'templateInvalid'
  | 'forbidden'
  | 'gone'
  | 'invalid'
  | 'generic';

export function bookingErrorKey(error: unknown): BookingErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case BOOKING_CONFIG_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case BOOKING_CONFIG_ERROR_CODES.SERVICE_NAME_TAKEN:
    case BOOKING_CONFIG_ERROR_CODES.RESOURCE_NAME_TAKEN:
      return 'nameTaken';
    case BOOKING_CONFIG_ERROR_CODES.RESOURCE_IN_USE:
      return 'inUse';
    case BOOKING_CONFIG_ERROR_CODES.SERVICE_ARCHIVED:
      return 'serviceArchived';
    case BOOKING_CONFIG_ERROR_CODES.SERVICE_IMAGE_INVALID:
      return 'imageInvalid';
    case BOOKING_CONFIG_ERROR_CODES.SERVICE_IMAGE_NOT_UPLOADED:
      return 'imageNotUploaded';
    case BOOKING_CONFIG_ERROR_CODES.OPENING_HOURS_OVERLAP:
      return 'hoursOverlap';
    case BOOKING_CONFIG_ERROR_CODES.PERFORMER_NOT_QUALIFIED:
      return 'notQualified';
    case BOOKING_CONFIG_ERROR_CODES.PERFORMER_NOT_ELIGIBLE:
    case BOOKING_CONFIG_ERROR_CODES.SERVICE_NOT_FOUND:
      return 'notEligible';
    case BOOKING_CONFIG_ERROR_CODES.CONSENT_VERSION_REQUIRED:
      return 'consentRequired';
  }
  if (error.code.endsWith('_LIMIT_REACHED')) return 'limit';
  if (error.code.startsWith('TEMPLATE_')) return 'templateInvalid';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  if (error.status === 400) return 'invalid';
  return 'generic';
}
