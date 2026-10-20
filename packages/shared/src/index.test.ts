import { describe, expect, it } from 'vitest';
import * as byPackageName from '@spamkt/shared';
import * as source from './index.js';
import { DEFAULT_LOCALE, DISPLAY_TIME_ZONE, isLocale, type Locale } from './index.js';

describe('@spamkt/shared', () => {
  // Consumers import the package by name. Without a build, that must resolve to the TypeScript
  // source (the "@spamkt/source" condition), not to a missing or stale dist/.
  it('resolves its package name to the source module', () => {
    expect(byPackageName).toBe(source);
  });

  // The test double lives only behind `@spamkt/shared/testing`, never in the root barrel.
  it('does not export FakeChannel from the root barrel', () => {
    expect(byPackageName).not.toHaveProperty('FakeChannel');
    expect(Object.keys(byPackageName).filter((name) => /fake/i.test(name))).toEqual([]);
  });

  it('displays times in Vietnam (UTC+7)', () => {
    const shown = new Intl.DateTimeFormat('en-GB', {
      timeZone: DISPLAY_TIME_ZONE,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date('2026-10-19T17:30:00Z'));
    expect(shown).toBe('00:30');
  });

  it('defaults to Vietnamese', () => {
    expect(DEFAULT_LOCALE).toBe('vi');
    expect(isLocale(DEFAULT_LOCALE)).toBe(true);
  });

  it.each<[unknown, boolean]>([
    ['vi', true],
    ['en', false],
    ['VI', false],
    ['', false],
    [undefined, false],
    [42, false],
  ])('isLocale(%j) is %s', (value, expected) => {
    expect(isLocale(value)).toBe(expected);
  });

  it('narrows unknown input to Locale', () => {
    const value: unknown = 'vi';
    const locale: Locale = isLocale(value) ? value : DEFAULT_LOCALE;
    expect(locale).toBe('vi');
  });
});
