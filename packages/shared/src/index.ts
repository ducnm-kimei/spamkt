// @spamkt/shared: types, zod schemas, the permission catalog and error codes shared by every app
// (architecture.md §3). S0-01b only proves the workspace builds and is tested; S0-05 adds the content.

/** Timestamps are stored in UTC and displayed in this zone (CLAUDE.md invariant 10). */
export const DISPLAY_TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** UI languages. Vietnamese is the default; the list is ready for i18n. */
export const SUPPORTED_LOCALES = ['vi'] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'vi';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

// FakeChannel is test-only and lives at `@spamkt/shared/testing`, outside this barrel.
export * from './messaging.js';
