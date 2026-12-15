import { DISPLAY_TIME_ZONE, PUBLIC_BOOKING_ERROR_CODES as codes } from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';

export function remainingSeconds(expiresAtIso: string, nowMs: number, skewMs: number) {
  return Math.max(0, Math.ceil((Date.parse(expiresAtIso) - (nowMs + skewMs)) / 1000));
}

export function formatCountdown(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

export function serverSkewMs(dateHeader: string | null | undefined, receivedAtMs: number) {
  const serverMs = Date.parse(dateHeader ?? '');
  return Number.isFinite(serverMs) ? serverMs - receivedAtMs : 0;
}

export function inDateRange(date: string, min: string, max: string) {
  return date >= min && date <= max;
}

export const isClockTime = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

// Booking times use Vietnam time (Asia/Ho_Chi_Minh, fixed UTC+7, no DST), never the browser zone.
export function localToIso(date: string, time: string) {
  const [y, m, d] = date.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, h!, min!) - 7 * 3_600_000).toISOString();
}

export function messageKeyFor(error: unknown) {
  if (!(error instanceof ApiError)) return 'network';
  switch (error.code) {
    case 'RATE_LIMITED':
      return 'rateLimited';
    case codes.BOOKING_LINK_INVALID:
      return 'invalidLink';
    case codes.BOOKING_DISABLED:
      return 'bookingDisabled';
    case codes.BOOKING_ALREADY_OPEN:
      return 'alreadyOpen';
    case codes.SLOT_TAKEN:
      return 'slotTaken';
    case codes.START_NOT_ON_STEP:
      return 'startNotAllowed';
    case codes.HOLD_EXPIRED:
      return 'holdExpired';
    case codes.INVALID_PHONE:
      return 'invalidPhone';
    case codes.CONSENT_TEXT_CHANGED:
      return 'consentChanged';
    default:
      return error.status === 429 ? 'rateLimited' : 'network';
  }
}

const money = new Intl.NumberFormat('vi-VN');
const day = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
});
const hour = new Intl.DateTimeFormat('vi-VN', {
  timeZone: DISPLAY_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export const formatVnd = (value: number) => `${money.format(value)}đ`;
export const formatDate = (iso: string) => day.format(new Date(iso));
export const formatTime = (iso: string) => hour.format(new Date(iso));
