import { expect, it } from 'vitest';
import {
  dayOfInstant,
  expiryBadge,
  formatDate,
  formatDay,
  packageStatusView,
} from '../lib/portal/package-view';

it.each([
  ['active', 'treatments.status.active', 'ok'],
  ['near_empty', 'treatments.status.near_empty', 'soon'],
  ['completed', 'treatments.status.completed', 'done'],
  ['expired', 'treatments.status.expired', 'warn'],
  ['something_new', 'treatments.status.active', 'ok'],
])('maps %s', (status, labelKey, tone) => {
  expect(packageStatusView(status)).toEqual({ labelKey, tone });
});

it.each([
  [undefined, null],
  [null, null],
  [0, { labelKey: 'treatments.expiryToday', days: 0 }],
  [3, { labelKey: 'treatments.expiryDays', days: 3 }],
])('expiry badge for daysLeft %s', (daysLeft, expected) => {
  expect(expiryBadge(daysLeft)).toEqual(expected);
});

it('formats dates', () => {
  expect(formatDate('2027-03-31')).toBe('31/03/2027');
  expect(formatDay('2027-03-31')).toBe('31/03');
});

it('uses the Vietnam day for an instant', () => {
  expect(dayOfInstant('2026-12-19T17:30:00Z')).toBe('20/12');
  expect(dayOfInstant('2026-12-19T16:30:00Z')).toBe('19/12');
});
