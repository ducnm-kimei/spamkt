'use client';
// Client side of lib/i18n.ts. The catalog is imported here (bundled once) rather than passed as a
// prop from the server layout, so it is not serialised again into every RSC payload.
//
// `now` comes from the server render (the root layout) and reaches the client inside the RSC
// payload, so a relative time formatted without an explicit `now` ("2 phút trước") is the same text
// on the server and at hydration. On a prerendered route it is the build time: anything that must
// stay current reads useNow({ updateInterval }) from use-intl, which starts from this value and then
// ticks on the client.
import type { ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from './i18n';

export function I18nProvider({ now, children }: Readonly<{ now: Date; children: ReactNode }>) {
  return (
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE} now={now}>
      {children}
    </IntlProvider>
  );
}
