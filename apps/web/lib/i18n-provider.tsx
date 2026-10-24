'use client';
// Client side of lib/i18n.ts. The catalog is imported here (bundled once) rather than passed as a
// prop from the server layout, so it is not serialised again into every RSC payload.
import type { ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from './i18n';

export function I18nProvider({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      {children}
    </IntlProvider>
  );
}
