import { describe, expect, it } from 'vitest';
import messages from '../messages/vi.json';
import { bookingErrorKind, bookingNoticeKey, type BookingErrorKind } from '../lib/booking/errors';
import { ApiError, INVALID_RESPONSE } from '../lib/portal/public';

const rows: [number, string, BookingErrorKind][] = [
  [409, 'SLOT_TAKEN', 'slotTaken'],
  [409, 'TOO_MANY_PENDING', 'tooManyPending'],
  [409, 'WHATEVER', 'conflict'],
  [410, 'HTTP_410', 'holdExpired'],
  [400, 'HOLD_EXPIRED', 'holdExpired'],
  [401, 'HTTP_401', 'needLogin'],
  [404, 'PORTAL_UNAVAILABLE', 'unavailable'],
  [404, 'NOT_FOUND', 'notFound'],
  [422, 'START_NOT_ON_STEP', 'stepMismatch'],
  [422, 'OTHER', 'generic'],
  [429, 'HTTP_429', 'rateLimited'],
  [0, 'NETWORK_ERROR', 'network'],
  [500, 'HTTP_500', 'server'],
  [200, INVALID_RESPONSE, 'server'],
  [400, 'BAD_REQUEST', 'generic'],
];

describe('bookingErrorKind', () => {
  it.each(rows)('%i %s -> %s', (status, code, kind) => {
    expect(bookingErrorKind(new ApiError(status, code))).toBe(kind);
  });
  it('maps a plain Error to generic', () => {
    expect(bookingErrorKind(new Error('x'))).toBe('generic');
  });
});

describe('bookingNoticeKey', () => {
  it('has no key for unavailable and a message for every other kind', () => {
    expect(bookingNoticeKey('unavailable')).toBeNull();
    const notice = messages.booking.notice as Record<string, string>;
    for (const kind of new Set(rows.map((r) => r[2]))) {
      if (kind === 'unavailable') continue;
      expect(bookingNoticeKey(kind)).toBe(`booking.notice.${kind}`);
      expect(notice[kind]).toBeTruthy();
    }
    expect(notice.needLogin).toBeTruthy();
  });
});
