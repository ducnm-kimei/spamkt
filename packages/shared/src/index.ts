// @spamkt/shared: types, zod schemas, the permission catalog and error codes shared by every app
// (architecture.md §3).
import { z } from 'zod';

/** A tenant id as withTenant accepts it (UUID); the API's config and data layer share this check. */
export const tenantIdSchema = z.uuid();

/** Timestamps are stored in UTC and displayed in this zone (CLAUDE.md invariant 10). */
export const DISPLAY_TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** UI languages. Vietnamese is the default; the list is ready for i18n. */
export const SUPPORTED_LOCALES = ['vi'] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'vi';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

// Test doubles (FakeChannel) never go in this barrel; they get the `@spamkt/shared/testing` subpath.
export * from './messaging.js';
export * from './errors.js';
export * from './api-contracts.js';
export * from './permissions.js';
export * from './queue.js';
export * from './dev-push.js';
