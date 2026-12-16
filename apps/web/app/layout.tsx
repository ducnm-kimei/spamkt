import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { themeInitScript } from '../lib/theme/theme';
import { brandColors } from '../lib/generated/brand-colors';
import { DEFAULT_LOCALE } from '../lib/i18n';
import { translator as t } from '../lib/i18n.server';
import { I18nProvider } from '../lib/i18n-provider';
import { PwaRegistration } from '../lib/pwa-registration';
import { InstallPromptListener } from '../lib/install-prompt';
import { QueryProvider } from '../lib/query-provider';
import { ToastProvider } from '../components/ui/toast';

const title = t('meta.title');

// app/manifest.ts is linked automatically. iOS reads the home-screen name and icon from these
// tags, not from the manifest, and only an installed (standalone) PWA may receive Web Push there.
export const metadata: Metadata = {
  title,
  description: t('meta.description'),
  applicationName: title,
  appleWebApp: { capable: true, title, statusBarStyle: 'default' },
  icons: {
    icon: [{ url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  // Next emits only the standard `mobile-web-app-capable` for appleWebApp.capable; older iOS
  // versions still look for the Apple-prefixed name.
  other: { 'apple-mobile-web-app-capable': 'yes' },
};

// Browser chrome colour per scheme, from the same brand token as the manifest's theme_color (the
// manifest itself can only carry the light value). Generated hex, so nothing is read at runtime.
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: brandColors.light.brand },
    { media: '(prefers-color-scheme: dark)', color: brandColors.dark.brand },
  ],
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang={DEFAULT_LOCALE} suppressHydrationWarning>
      <head>
        <script
          id="theme-init"
          dangerouslySetInnerHTML={{
            __html: themeInitScript({
              light: brandColors.light.brand,
              dark: brandColors.dark.brand,
            }),
          }}
        />
      </head>
      <body className="min-h-dvh bg-surface font-sans text-ink antialiased">
        {/* Client providers around the page only; the service worker registration needs neither.
            `now`: the render time, shared with hydration (lib/i18n-provider.tsx). */}
        <I18nProvider now={new Date()}>
          <QueryProvider>
            <ToastProvider>{children}</ToastProvider>
          </QueryProvider>
        </I18nProvider>
        <PwaRegistration />
        <InstallPromptListener />
      </body>
    </html>
  );
}
