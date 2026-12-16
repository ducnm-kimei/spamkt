'use client';
import { BRAND_COLORS, type BrandColor, LEGACY_BRAND_COLOR_HEX } from '@spamkt/shared';
import { useEffect } from 'react';
import { brandColors, brandShadeByColour } from '../generated/brand-colors';
import { brandThemeColour } from './theme';

// Marks <html> with the tenant's brand colour so app/globals.css swaps the brand tokens, and sets
// the browser chrome colour (<meta name="theme-color">, one tag per scheme) to the same shade.
// Without a choice, or for the default pink, the attribute is absent and the pink values from
// layout.tsx apply. Cleanup restores them when the signed-in shell unmounts, so the login pages
// keep the default. The web app manifest keeps the default colour: it is built ahead of time with
// the PWA icons, so the installed app's title bar stays pink until the manifest becomes per-tenant.
const SCHEME_MEDIA = {
  light: '(prefers-color-scheme: light)',
  dark: '(prefers-color-scheme: dark)',
} as const;
const shades = brandShadeByColour as Partial<Record<BrandColor, { light: string; dark: string }>>;

function setThemeColour(scheme: keyof typeof SCHEME_MEDIA, colour: string): void {
  document
    .querySelector<HTMLMetaElement>(`meta[name="theme-color"][media="${SCHEME_MEDIA[scheme]}"]`)
    ?.setAttribute('content', colour);
}

function restoreDefaults(): void {
  setThemeColour('light', brandColors.light.brand);
  setThemeColour('dark', brandColors.dark.brand);
}

// A manual Light/Dark choice writes one untagged theme-color meta (lib/theme/theme.ts). The browser
// prefers it over the media-tagged pair above, so it must follow the tenant shade too.
function syncManualThemeColour(): void {
  const mode = document.documentElement.dataset.theme;
  if (mode !== 'light' && mode !== 'dark') return;
  document
    .getElementById('theme-color-manual')
    ?.setAttribute('content', brandThemeColour(mode, brandColors[mode].brand));
}

// TEMPORARY: replaced by brandPalette CSS variables in S21-05c. The API now sends lowercase hex;
// until then a hex maps back to its legacy name, and any other hex means no choice (default theme).
export function useBrandColour(brand: string | null | undefined): void {
  useEffect(() => {
    const root = document.documentElement;
    const name: BrandColor | undefined = brand
      ? BRAND_COLORS.find((n) => LEGACY_BRAND_COLOR_HEX[n] === brand.toLowerCase())
      : undefined;
    const shade = name ? shades[name] : undefined;
    if (name) root.dataset.brand = name;
    if (shade) {
      setThemeColour('light', shade.light);
      setThemeColour('dark', shade.dark);
    }
    syncManualThemeColour();
    return () => {
      delete root.dataset.brand;
      restoreDefaults();
      syncManualThemeColour();
    };
  }, [brand]);
}
