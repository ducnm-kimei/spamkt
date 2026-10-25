// Translator for server components, metadata and route files (manifest). `server-only`: importing
// it from a client component fails the build, so client bundles never carry a second translator;
// they use useTranslations() under <I18nProvider>.
import 'server-only';
import { createTranslator } from 'use-intl/core';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from './i18n';

/** Stateless: safe to share between requests. */
export const translator = createTranslator({
  locale: DEFAULT_LOCALE,
  messages,
  timeZone: TIME_ZONE,
});
