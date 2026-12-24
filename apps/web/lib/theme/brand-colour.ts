'use client';
import { brandPalette, type BrandPalette } from '@spamkt/shared';
import { useEffect } from 'react';
import { brandColors } from '../generated/brand-colors';
import { brandThemeColour } from './theme';

// Applies the tenant's brand colour at run time (S21-05c). The palette comes from brandPalette
// (shared package code, the same one the customer portal uses); it is set as --tenant-* variables
// on <html>, which app/globals.css maps onto the --color-brand* tokens for light and dark under
// [data-tenant-brand]. The browser chrome colour (<meta name="theme-color">, one tag per scheme)
// takes the same brand shade. Without a valid colour the attribute and variables are absent and the
// pink defaults from globals.css and layout.tsx apply. Cleanup restores the colours the tags had
// before (the server rendered them per host from the brand info, S23-02d), so the login pages keep
// the host's colour. The web app manifest is per tenant too (app/manifest.ts), so the installed
// app's title bar already follows the brand.
const SCHEME_MEDIA = {
  light: '(prefers-color-scheme: light)',
  dark: '(prefers-color-scheme: dark)',
} as const;

function paletteFor(brand: string | null | undefined): BrandPalette | null {
  if (!brand) return null;
  try {
    return brandPalette(brand);
  } catch {
    return null;
  }
}

const VARIABLES = [
  '--tenant-brand',
  '--tenant-brand-deep',
  '--tenant-brand-soft',
  '--tenant-on-brand',
  '--tenant-brand-dark',
  '--tenant-brand-deep-dark',
  '--tenant-brand-soft-dark',
  '--tenant-on-brand-dark',
] as const;

function variablesOf({ light, dark }: BrandPalette): Record<(typeof VARIABLES)[number], string> {
  return {
    '--tenant-brand': light.brand,
    '--tenant-brand-deep': light.deep,
    '--tenant-brand-soft': light.soft,
    '--tenant-on-brand': light.onBrand,
    '--tenant-brand-dark': dark.brand,
    '--tenant-brand-deep-dark': dark.deep,
    '--tenant-brand-soft-dark': dark.soft,
    '--tenant-on-brand-dark': dark.onBrand,
  };
}

function setThemeColour(scheme: keyof typeof SCHEME_MEDIA, colour: string): void {
  document
    .querySelector<HTMLMetaElement>(`meta[name="theme-color"][media="${SCHEME_MEDIA[scheme]}"]`)
    ?.setAttribute('content', colour);
}

function themeColourOf(scheme: keyof typeof SCHEME_MEDIA): string {
  return (
    document
      .querySelector<HTMLMetaElement>(`meta[name="theme-color"][media="${SCHEME_MEDIA[scheme]}"]`)
      ?.getAttribute('content') ?? brandColors[scheme].brand
  );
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

export function useBrandColour(brand: string | null | undefined): void {
  useEffect(() => {
    const root = document.documentElement;
    const palette = paletteFor(brand);
    const before = { light: themeColourOf('light'), dark: themeColourOf('dark') };
    if (palette) {
      root.dataset.tenantBrand = '';
      for (const [name, value] of Object.entries(variablesOf(palette))) {
        root.style.setProperty(name, value);
      }
      setThemeColour('light', palette.light.brand);
      setThemeColour('dark', palette.dark.brand);
    }
    syncManualThemeColour();
    return () => {
      delete root.dataset.tenantBrand;
      for (const name of VARIABLES) root.style.removeProperty(name);
      setThemeColour('light', before.light);
      setThemeColour('dark', before.dark);
      syncManualThemeColour();
    };
  }, [brand]);
}
