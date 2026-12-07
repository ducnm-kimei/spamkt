import { DEFAULT_LOCALE } from '@spamkt/shared';
import type { MetadataRoute } from 'next';
import { t } from '../lib/i18n';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/khach/',
    start_url: '/khach/',
    scope: '/khach/',
    name: t('meta.title'),
    short_name: t('meta.title'),
    description: t('meta.description'),
    lang: DEFAULT_LOCALE,
    dir: 'ltr',
    display: 'standalone',
    icons: [
      { src: '/khach/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/khach/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: '/khach/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
