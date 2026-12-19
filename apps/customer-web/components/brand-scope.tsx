'use client';
// Applies the spa's published brand colour at run time (S10-05h). The palette comes from
// brandPalette (shared package code; the API manifest uses the raw primary colour), passed as
// --tenant-* variables that globals.css maps onto the --color-brand* tokens for light and dark.
// Until the home loads, while the portal is unavailable, or for a malformed colour, the default
// tokens stay as they are. Nothing is stored.
import { brandPalette, type BrandPalette } from '@spamkt/shared';
import { useEffect, useMemo, type CSSProperties, type ReactNode } from 'react';
import { usePublicHome } from '../lib/portal/public';

function paletteFor(primaryColor: string | undefined): BrandPalette | null {
  if (primaryColor === undefined) return null;
  try {
    return brandPalette(primaryColor);
  } catch {
    return null;
  }
}

function brandVariables({ light, dark }: BrandPalette): CSSProperties {
  return {
    '--tenant-brand': light.brand,
    '--tenant-brand-deep': light.deep,
    '--tenant-brand-soft': light.soft,
    '--tenant-brand-softer': light.softer,
    '--tenant-on-brand': light.onBrand,
    '--tenant-brand-dark': dark.brand,
    '--tenant-brand-deep-dark': dark.deep,
    '--tenant-brand-soft-dark': dark.soft,
    '--tenant-brand-softer-dark': dark.softer,
    '--tenant-on-brand-dark': dark.onBrand,
  } as CSSProperties;
}

export function BrandScope({ children }: Readonly<{ children: ReactNode }>) {
  const home = usePublicHome();
  const palette = useMemo(() => paletteFor(home.data?.spa.primaryColor), [home.data]);

  useEffect(() => {
    if (palette === null) return;
    let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta === null) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.append(meta);
    }
    meta.content = palette.themeColor;
  }, [palette]);

  const displayName = home.data?.spa.displayName;
  useEffect(() => {
    if (typeof displayName !== 'string' || displayName === '') return;
    // The framework's metadata title can be applied again right after this effect (browser E2E:
    // the spa name at 362 ms, the default title at 367 ms), so keep the spa name until it unmounts.
    const apply = () => {
      if (document.title !== displayName) document.title = displayName;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { childList: true, characterData: true, subtree: true });
    let meta = document.head.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (meta === null) {
      meta = document.createElement('meta');
      meta.name = 'apple-mobile-web-app-title';
      document.head.append(meta);
    }
    meta.content = displayName;
    return () => observer.disconnect();
  }, [displayName]);

  return (
    <div
      className="khach-brand"
      data-tenant-brand={palette === null ? undefined : ''}
      style={palette === null ? undefined : brandVariables(palette)}
    >
      {children}
    </div>
  );
}
