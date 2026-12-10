import { brandShadeByColour } from '../generated/brand-colors';

export type ThemeMode = 'system' | 'light' | 'dark';
export const THEME_STORAGE_KEY = 'spamkt-theme';
type ThemeHex = { light: string; dark: string };
const shadeByBrand: Partial<Record<string, ThemeHex>> = brandShadeByColour;

/**
 * Browser chrome colour for a manual scheme. While <html> carries data-brand, it is the tenant's
 * shade, so a manual Light/Dark choice keeps the tenant colour; otherwise the default `fallback`.
 */
export function brandThemeColour(mode: 'light' | 'dark', fallback: string): string {
  const brand = document.documentElement.dataset.brand;
  const shade = brand ? shadeByBrand[brand] : undefined;
  return shade ? shade[mode] : fallback;
}

export function parseThemeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function readStoredTheme(): ThemeMode {
  try {
    return parseThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function storeTheme(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Preferences remain usable when the browser denies storage access.
  }
}

export function applyTheme(mode: ThemeMode, hex: ThemeHex): void {
  const root = document.documentElement;
  const existing = document.getElementById('theme-color-manual');
  if (mode === 'system') {
    root.removeAttribute('data-theme');
    existing?.remove();
    return;
  }
  root.dataset.theme = mode;
  const meta = existing ?? document.createElement('meta');
  meta.id = 'theme-color-manual';
  meta.setAttribute('name', 'theme-color');
  meta.setAttribute('content', brandThemeColour(mode, hex[mode]));
  meta.removeAttribute('media');
  document.head.prepend(meta);
}

/** Blocking head script: no imports or runtime CSS parsing, and no storage errors escape. */
export function themeInitScript(hex: ThemeHex): string {
  // Escape markup delimiters even though callers use only generated brand colours.
  const colours = JSON.stringify(hex).replace(/</g, '\\u003c');
  return `(function(){try{
var mode;try{mode=window.localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});}catch(_){}
var root=document.documentElement,meta=document.getElementById('theme-color-manual');
if(mode!=='light'&&mode!=='dark'){root.removeAttribute('data-theme');if(meta)meta.remove();return;}
root.setAttribute('data-theme',mode);
if(!meta)meta=document.createElement('meta');
meta.id='theme-color-manual';meta.setAttribute('name','theme-color');
meta.setAttribute('content',${colours}[mode]);meta.removeAttribute('media');document.head.prepend(meta);
}catch(_){}})();`;
}
