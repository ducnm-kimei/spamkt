import { DEFAULT_LOCALE, DISPLAY_TIME_ZONE } from '@spamkt/shared';
// Load the package root types so the AppConfig module augmentation resolves.
import type {} from 'use-intl';
import { createTranslator } from 'use-intl/core';
import messages from '../messages/vi.json';

export { messages };
export type CustomerMessages = typeof messages;

// Stateless and shared by server and client; dates always use the spa display time zone.
export const t = createTranslator({
  locale: DEFAULT_LOCALE,
  messages,
  timeZone: DISPLAY_TIME_ZONE,
});

declare module 'use-intl' {
  interface AppConfig {
    Locale: typeof DEFAULT_LOCALE;
    Messages: CustomerMessages;
  }
}
