import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import './globals.css';
import { getBrandInfo } from '../lib/brand/brand-info.server';
import { brandMetadata, brandViewport } from '../lib/brand/brand-meta';
import { themeInitScript } from '../lib/theme/theme';
import { brandColors } from '../lib/generated/brand-colors';
import { DEFAULT_LOCALE } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { PwaRegistration } from '../lib/pwa-registration';
import { InstallPromptListener } from '../lib/install-prompt';
import { QueryProvider } from '../lib/query-provider';
import { ToastProvider } from '../components/ui/toast';

// Per host (S23-02d): the favicon, title and theme colour come from the spa's brand (API
// GET /brand/info, cached for seconds); the platform host, an unknown host or an API failure give
// the default spamkt brand. Reading the Host header makes the layout render per request.
export async function generateMetadata(): Promise<Metadata> {
  return brandMetadata(await getBrandInfo((await headers()).get('host')));
}

export async function generateViewport(): Promise<Viewport> {
  return brandViewport(await getBrandInfo((await headers()).get('host')));
}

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
