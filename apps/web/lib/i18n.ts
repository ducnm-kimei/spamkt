// Vietnamese UI strings (DoD §7) with use-intl. One catalog, messages/vi.json, and no locale in the
// URL: every route stays where it is. Server components and metadata translate with `translator`
// below; client components call useTranslations() from use-intl under <I18nProvider>
// (lib/i18n-provider.tsx), which the root layout mounts. Dates and times format in
// Asia/Ho_Chi_Minh whatever the device's own time zone, so the server render and the hydrated page
// agree.
import { createTranslator } from 'use-intl/core';
import messages from '../messages/vi.json';

export const DEFAULT_LOCALE = 'vi';
export const TIME_ZONE = 'Asia/Ho_Chi_Minh';

export type AppMessages = typeof messages;

// Typed keys and arguments for useTranslations() and createTranslator(): a key missing from
// vi.json, or a placeholder without its value, fails the typecheck (make lint) instead of rendering
// a fallback.
declare module 'use-intl' {
  interface AppConfig {
    Locale: typeof DEFAULT_LOCALE;
    Messages: AppMessages;
  }
}

export { messages };

/** Translator for server components and metadata. Stateless: safe to share between requests. */
export const translator = createTranslator({
  locale: DEFAULT_LOCALE,
  messages,
  timeZone: TIME_ZONE,
});
