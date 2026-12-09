import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { AppStatus } from '../components/app-status';
import { t } from '../lib/i18n';
import { PwaRegistration } from '../lib/pwa-registration';
import { PortalQueryProvider } from '../lib/portal/public';
import './globals.css';

export const metadata: Metadata = {
  title: t('meta.title'),
  description: t('meta.description'),
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  colorScheme: 'light dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi">
      <body>
        <PwaRegistration />
        <PortalQueryProvider>
          <div className="khach-column">
            <AppStatus />
            {children}
          </div>
        </PortalQueryProvider>
      </body>
    </html>
  );
}
