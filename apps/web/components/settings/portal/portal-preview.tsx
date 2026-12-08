'use client';

import { brandPalette, PORTAL_DEFAULT_BRAND, type BrandPalette } from '@spamkt/shared';
import { useTranslations } from 'use-intl';

export function PortalPreview({
  displayName,
  intro,
  primaryColor,
  logoUrl,
  coverUrl,
}: Readonly<{
  displayName: string;
  intro: string;
  primaryColor: string;
  logoUrl: string | null;
  coverUrl: string | null;
}>) {
  const t = useTranslations('settings.portal');
  let palette: BrandPalette;
  try {
    palette = brandPalette(primaryColor);
  } catch {
    palette = brandPalette(PORTAL_DEFAULT_BRAND);
  }
  const { light } = palette;
  return (
    <section
      aria-label={t('preview.label')}
      className="w-[390px] max-w-full overflow-hidden rounded-card border border-line bg-surface text-ink"
    >
      <header
        className="flex items-center gap-3 p-4"
        style={{ background: light.soft, color: light.deep }}
      >
        {logoUrl ? (
          <img
            src={logoUrl}
            alt={t('assets.logo')}
            className="size-12 rounded-control object-contain"
          />
        ) : (
          <span
            className="flex size-12 shrink-0 items-center justify-center rounded-control text-lg font-bold"
            style={{ background: light.brand, color: light.onBrand }}
          >
            {displayName.trim().charAt(0).toUpperCase()}
          </span>
        )}
        <strong className="min-w-0 break-words text-lg">{displayName}</strong>
      </header>
      {coverUrl ? (
        <img src={coverUrl} alt={t('assets.cover')} className="aspect-video w-full object-cover" />
      ) : (
        <div
          className="aspect-video"
          style={{ background: `linear-gradient(135deg, ${light.brand}, ${light.deep})` }}
        />
      )}
      <div className="space-y-4 p-4">
        <p className="line-clamp-3 text-sm">{intro}</p>
        <div className="grid grid-cols-3 gap-2">
          {(['book', 'call', 'zalo'] as const).map((key) => (
            <span
              key={key}
              className="rounded-control px-2 py-3 text-center text-xs font-semibold"
              style={{ background: light.soft, color: light.deep }}
            >
              {t(`preview.${key}`)}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}
