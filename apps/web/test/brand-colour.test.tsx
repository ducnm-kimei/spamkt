// @vitest-environment jsdom
import { brandPalette, LEGACY_BRAND_COLOR_HEX as HEX } from '@spamkt/shared';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brandColors } from '../lib/generated/brand-colors';
import { useBrandColour } from '../lib/theme/brand-colour';
import { THEME_STORAGE_KEY, themeInitScript } from '../lib/theme/theme';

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

const VARIABLES = [
  '--tenant-brand',
  '--tenant-brand-deep',
  '--tenant-brand-soft',
  '--tenant-on-brand',
  '--tenant-brand-dark',
  '--tenant-brand-deep-dark',
  '--tenant-brand-soft-dark',
  '--tenant-on-brand-dark',
];
const root = () => document.documentElement;
const variable = (name: string) => root().style.getPropertyValue(name);
const expectNoBrand = () => {
  expect(root().dataset.tenantBrand).toBeUndefined();
  for (const name of VARIABLES) expect(variable(name), name).toBe('');
  expect(themeColourTags().light.content).toBe(brandColors.light.brand);
  expect(themeColourTags().dark.content).toBe(brandColors.dark.brand);
};

describe('tenant brand colour', () => {
  beforeEach(() => {
    document.head.innerHTML =
      `<meta name="theme-color" media="${LIGHT}" content="${brandColors.light.brand}">` +
      `<meta name="theme-color" media="${DARK}" content="${brandColors.dark.brand}">`;
  });

  afterEach(() => {
    delete root().dataset.tenantBrand;
    delete root().dataset.theme;
    for (const name of VARIABLES) root().style.removeProperty(name);
    document.head.innerHTML = '';
  });

  it('sets the palette variables and theme-color tags for any hex, and clears them on unmount', () => {
    const hex = HEX.teal;
    const palette = brandPalette(hex);
    const { unmount } = renderHook(() => useBrandColour(hex));
    expect(root().dataset.tenantBrand).toBe('');
    expect(variable('--tenant-brand')).toBe(palette.light.brand);
    expect(variable('--tenant-brand-deep')).toBe(palette.light.deep);
    expect(variable('--tenant-brand-soft')).toBe(palette.light.soft);
    expect(variable('--tenant-on-brand')).toBe(palette.light.onBrand);
    expect(variable('--tenant-brand-dark')).toBe(palette.dark.brand);
    expect(variable('--tenant-brand-deep-dark')).toBe(palette.dark.deep);
    expect(variable('--tenant-brand-soft-dark')).toBe(palette.dark.soft);
    expect(variable('--tenant-on-brand-dark')).toBe(palette.dark.onBrand);
    expect(themeColourTags().light.content).toBe(palette.light.brand);
    expect(themeColourTags().dark.content).toBe(palette.dark.brand);
    unmount();
    expectNoBrand();
  });

  it('puts back the colours the tags had before (the host brand rendered by the server)', () => {
    const rendered = { light: HEX.blue, dark: HEX.violet };
    themeColourTags().light.setAttribute('content', rendered.light);
    themeColourTags().dark.setAttribute('content', rendered.dark);
    const { unmount } = renderHook(() => useBrandColour(HEX.teal));
    expect(themeColourTags().light.content).toBe(brandPalette(HEX.teal).light.brand);
    unmount();
    expect(themeColourTags().light.content).toBe(rendered.light);
    expect(themeColourTags().dark.content).toBe(rendered.dark);
  });

  it('follows a change of colour and returns to the defaults without one', () => {
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: HEX.teal as string | null },
    });
    rerender({ brand: HEX.violet });
    expect(variable('--tenant-brand')).toBe(brandPalette(HEX.violet).light.brand);
    expect(themeColourTags().dark.content).toBe(brandPalette(HEX.violet).dark.brand);
    rerender({ brand: null });
    expectNoBrand();
    rerender({ brand: HEX.blue.toUpperCase() });
    expect(variable('--tenant-brand')).toBe(brandPalette(HEX.blue).light.brand);
    unmount();
    expectNoBrand();
  });

  it.each(['teal', `#${'12345'}`, ''])('treats %j as no choice (default theme)', (brand) => {
    const { unmount } = renderHook(() => useBrandColour(brand));
    expectNoBrand();
    unmount();
  });

  it('keeps the tenant shade on the manual theme-color tag, before and after a manual choice', () => {
    document.head.insertAdjacentHTML(
      'afterbegin',
      `<meta id="theme-color-manual" name="theme-color" content="${brandColors.light.brand}">`,
    );
    root().dataset.theme = 'light';
    const manual = () => document.getElementById('theme-color-manual') as HTMLMetaElement;
    const { rerender, unmount } = renderHook(({ brand }) => useBrandColour(brand), {
      initialProps: { brand: HEX.teal as string | null },
    });
    expect(manual().content).toBe(brandPalette(HEX.teal).light.brand);
    root().dataset.theme = 'dark';
    rerender({ brand: HEX.blue });
    expect(manual().content).toBe(brandPalette(HEX.blue).dark.brand);
    unmount();
    expect(manual().content).toBe(brandColors.dark.brand);
  });

  it('manual theme-color follows the host colours rendered by the server, also after cleanup', () => {
    const host = { light: HEX.emerald, dark: HEX.amber };
    document.head.innerHTML =
      `<meta name="theme-color" media="${LIGHT}" content="${host.light}">` +
      `<meta name="theme-color" media="${DARK}" content="${host.dark}">`;
    root().dataset.theme = 'dark';
    document.head.insertAdjacentHTML(
      'afterbegin',
      `<meta id="theme-color-manual" name="theme-color" content="${HEX.slate}">`,
    );
    const manual = () => document.getElementById('theme-color-manual') as HTMLMetaElement;
    const { unmount } = renderHook(() => useBrandColour(null));
    expect(manual().content).toBe(host.dark);
    unmount();
    expect(manual().content).toBe(host.dark);
  });

  it('themeInitScript picks the host colour from the media tags, else the default hex', () => {
    const run = () => new Function(themeInitScript({ light: HEX.pink, dark: HEX.red }))();
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    document.head.innerHTML = `<meta name="theme-color" media="${LIGHT}" content="${HEX.emerald}">`;
    run();
    expect((document.getElementById('theme-color-manual') as HTMLMetaElement).content).toBe(
      HEX.emerald,
    );
    document.head.innerHTML = '';
    run();
    expect((document.getElementById('theme-color-manual') as HTMLMetaElement).content).toBe(
      HEX.pink,
    );
    window.localStorage.removeItem(THEME_STORAGE_KEY);
  });
});
