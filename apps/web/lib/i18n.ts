// Vietnamese UI strings (DoD §7) with use-intl. One catalog, messages/vi.json, and no locale in the
// URL: every route stays where it is. This module holds only what both sides need (locale, time
// zone, catalog, typing). Server components and metadata translate with `translator` from
// lib/i18n.server.ts; client components call useTranslations() from use-intl under <I18nProvider>
// (lib/i18n-provider.tsx), which the root layout mounts. Dates and times format in
// Asia/Ho_Chi_Minh whatever the server's or the device's own time zone (CLAUDE.md invariant 10).
import { DEFAULT_LOCALE, DISPLAY_TIME_ZONE } from '@spamkt/shared';
import baseMessages from '../messages/vi.json';
// Additive catalog of the inventory screens embedded in other modules (S8-17): kept beside vi.json so
// the base catalog stays untouched. Its top-level namespaces must not overlap vi.json (tested in
// appointment-consumption-query.test.ts).
import inventoryContextMessages from '../messages/inventory-context.vi.json';

const messages = { ...baseMessages, ...inventoryContextMessages };

export { DEFAULT_LOCALE, messages };
export const TIME_ZONE = DISPLAY_TIME_ZONE;

export type AppMessages = typeof baseMessages & typeof inventoryContextMessages;

// Typed keys and arguments for useTranslations() and createTranslator(): a key missing from
// vi.json, or a placeholder without its value, fails the typecheck (make lint) instead of rendering
// a fallback.
declare module 'use-intl' {
  interface AppConfig {
    Locale: typeof DEFAULT_LOCALE;
    Messages: AppMessages;
  }
}
