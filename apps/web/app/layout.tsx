import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import messages from '../messages/vi.json';
import './globals.css';
import { brandColors } from '../lib/generated/brand-colors';
import { PwaRegistration } from '../lib/pwa-registration';

// app/manifest.ts is linked automatically. iOS reads the home-screen name and icon from these
// tags, not from the manifest, and only an installed (standalone) PWA may receive Web Push there.
export const metadata: Metadata = {
  title: messages.meta.title,
  description: messages.meta.description,
  applicationName: messages.meta.title,
  appleWebApp: { capable: true, title: messages.meta.title, statusBarStyle: 'default' },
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
    <html lang="vi">
      <body className="min-h-dvh bg-surface font-sans text-ink antialiased">
        {children}
        <PwaRegistration />
      </body>
    </html>
  );
}
