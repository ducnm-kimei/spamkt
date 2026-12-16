// @vitest-environment jsdom
import { BRAND_COLORS, LEGACY_BRAND_COLOR_HEX as HEX } from '@spamkt/shared';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brandColors, brandShadeByColour } from '../lib/generated/brand-colors';
import { BRAND_CHOICES } from '../tooling/brand-tokens.mjs';
import { useBrandColour } from '../lib/theme/brand-colour';

const LIGHT = '(prefers-color-scheme: light)';
const DARK = '(prefers-color-scheme: dark)';

function themeColourTags(): { light: HTMLMetaElement; dark: HTMLMetaElement } {
  const meta = (media: string) => {
    const tag = document.querySelector<HTMLMetaElement>(
      `meta[name="theme-color"][media="${media}"]`,
    );
    if (!tag) throw new Error(`missing theme-color tag for ${media}`);
    return tag;
  };
  return { light: meta(LIGHT), dark: meta(DARK) };
}

describe('tenant brand colour', () => {
  beforeEach(() => {
    document.head.innerHTML =
      `<meta name="theme-color" media="${LIGHT}" content="${brandColors.light.brand}">` +
      `<meta name="theme-color" media="${DARK}" content="${brandColors.dark.brand}">`;
  });

  afterEach(() => {
    delete document.documentElement.dataset.brand;
    document.head.innerHTML = '';
  });

  it('sets data-brand while mounted and removes it on unmount', () => {
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: HEX.teal as string | null },
    });
    expect(document.documentElement.dataset.brand).toBe('teal');
    rerender({ brand: HEX.blue });
    expect(document.documentElement.dataset.brand).toBe('blue');
    rerender({ brand: null });
    expect(document.documentElement.dataset.brand).toBeUndefined();
    rerender({ brand: HEX.violet });
    unmount();
    expect(document.documentElement.dataset.brand).toBeUndefined();
  });

  it('treats a hex outside the legacy palette as no choice (default theme)', () => {
    const { unmount } = renderHook(() => useBrandColour(`#${'123456'}`));
    expect(document.documentElement.dataset.brand).toBeUndefined();
    expect(themeColourTags().light.content).toBe(brandColors.light.brand);
    expect(themeColourTags().dark.content).toBe(brandColors.dark.brand);
    unmount();
  });

  it('sets the theme-color tags to the chosen shade per scheme and restores pink on unmount', () => {
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: HEX.teal as string | null },
    });
    expect(themeColourTags().light.content).toBe(brandShadeByColour.teal.light);
    expect(themeColourTags().dark.content).toBe(brandShadeByColour.teal.dark);
    rerender({ brand: HEX.pink });
    expect(themeColourTags().light.content).toBe(brandColors.light.brand);
    expect(themeColourTags().dark.content).toBe(brandColors.dark.brand);
    rerender({ brand: HEX.emerald });
    unmount();
    expect(themeColourTags().light.content).toBe(brandColors.light.brand);
    expect(themeColourTags().dark.content).toBe(brandColors.dark.brand);
  });

  it('keeps the tenant shade on the manual theme-color tag, before and after a manual choice', () => {
    document.head.insertAdjacentHTML(
      'afterbegin',
      `<meta id="theme-color-manual" name="theme-color" content="${brandColors.light.brand}">`,
    );
    document.documentElement.dataset.theme = 'light';
    const manual = () => document.getElementById('theme-color-manual') as HTMLMetaElement;
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: HEX.teal as string | null },
    });
    expect(manual().content).toBe(brandShadeByColour.teal.light);
    document.documentElement.dataset.theme = 'dark';
    rerender({ brand: HEX.blue });
    expect(manual().content).toBe(brandShadeByColour.blue.dark);
    unmount();
    expect(manual().content).toBe(brandColors.dark.brand);
    delete document.documentElement.dataset.theme;
  });

  it('generates a shade for every non-pink tenant colour, and no other', () => {
    expect([...BRAND_CHOICES].sort()).toEqual(BRAND_COLORS.filter((c) => c !== 'pink').sort());
    expect(Object.keys(brandShadeByColour).sort()).toEqual([...BRAND_CHOICES].sort());
  });
});
