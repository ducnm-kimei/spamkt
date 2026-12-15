import { expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  formatCountdown,
  inDateRange,
  isClockTime,
  localToIso,
  messageKeyFor,
  remainingSeconds,
  serverSkewMs,
} from '../lib/public-booking/model';

const expiry = '2026-11-19T03:15:00Z';
const expiryMs = Date.parse(expiry);

it.each([
  [-872_000, 0, 872],
  [-871_001, 0, 872],
  [0, 0, 0],
  [1_000, 0, 0],
  [-812_000, -60_000, 872],
])('computes remaining seconds at offset %i with skew %i', (offset, skew, expected) => {
  expect(remainingSeconds(expiry, expiryMs + offset, skew)).toBe(expected);
});

it.each([
  [undefined, 0],
  ['rác', 0],
  ['Thu, 19 Nov 2026 03:14:00 GMT', -60_000],
])('computes server skew for %s', (header, expected) => {
  expect(serverSkewMs(header, expiryMs)).toBe(expected);
});

it.each([
  [0, '00:00'],
  [59, '00:59'],
  [872, '14:32'],
])('formats %i seconds', (seconds, expected) => {
  expect(formatCountdown(seconds)).toBe(expected);
});

it.each([
  ['2026-11-18', false],
  ['2026-11-19', true],
  ['2026-11-21', true],
  ['2026-11-22', false],
])('checks the inclusive date range for %s', (date, expected) => {
  expect(inDateRange(date, '2026-11-19', '2026-11-21')).toBe(expected);
});

it.each([
  ['2026-11-19', '09:15', '2026-11-19T02:15:00.000Z'],
  ['2026-11-19', '09:20', '2026-11-19T02:20:00.000Z'],
  ['2026-11-19', '00:00', '2026-11-18T17:00:00.000Z'],
  ['2026-11-19', '23:59', '2026-11-19T16:59:00.000Z'],
])('converts local %s %s to a UTC instant', (day, time, expected) => {
  expect(localToIso(day, time)).toBe(expected);
});

it.each(['09:15', '00:00', '23:59'])('accepts clock time %s', (time) => {
  expect(isClockTime(time)).toBe(true);
});

it.each(['', '24:00', '9:15', '09:60', '09:15:30'])('rejects clock time %s', (time) => {
  expect(isClockTime(time)).toBe(false);
});

it.each([
  ['RATE_LIMITED', 'rateLimited'],
  ['SLOT_TAKEN', 'slotTaken'],
  ['START_NOT_ON_STEP', 'startNotAllowed'],
  ['HOLD_EXPIRED', 'holdExpired'],
  ['INVALID_PHONE', 'invalidPhone'],
  ['CONSENT_TEXT_CHANGED', 'consentChanged'],
  ['BOOKING_LINK_INVALID', 'invalidLink'],
  ['BOOKING_DISABLED', 'bookingDisabled'],
  ['BOOKING_ALREADY_OPEN', 'alreadyOpen'],
  ['UNRECOGNIZED_CODE', 'network'],
])('maps API code %s to a public message', (code, expected) => {
  const error = ApiError.fromResponse(new Response(null, { status: 400 }), {
    type: 'about:blank',
    title: 'Error',
    status: 400,
    code,
    instance: '/',
    requestId: 'r',
  });
  expect(error.code).toBe(code);
  expect(messageKeyFor(error)).toBe(expected);
});

it.each([
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
])('treats HTTP %i with generic code %s as retryable', (status, code) => {
  expect(messageKeyFor(new ApiError(status, null, '', code))).toBe('network');
});
