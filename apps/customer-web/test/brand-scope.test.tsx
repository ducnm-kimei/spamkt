// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { PORTAL_DEFAULT_BRAND, brandPalette } from '@spamkt/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrandScope } from '../components/brand-scope';
import { PortalQueryProvider } from '../lib/portal/public';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function homeWithColor(primaryColor: string) {
  return {
    spa: {
      displayName: 'Lavender Spa',
      intro: null,
      primaryColor,
      showPrices: true,
      logoUrl: null,
      coverUrl: null,
    },
    branches: [],
    serviceGroups: [],
  };
}

function renderScope(response: () => Response) {
  const fetchMock = vi.fn(async () => response());
  vi.stubGlobal('fetch', fetchMock);
  render(
    <PortalQueryProvider>
      <BrandScope>
        <p>nội dung</p>
      </BrandScope>
    </PortalQueryProvider>,
  );
  return { fetchMock, wrapper: () => screen.getByText('nội dung').parentElement! };
}

const themeColor = () =>
  document.head.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? null;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const meta of document.head.querySelectorAll('meta[name="theme-color"]')) meta.remove();
});

it('applies the published brand to light and dark tokens and the theme colour', async () => {
  const palette = brandPalette(PORTAL_DEFAULT_BRAND);
  const { wrapper } = renderScope(() => jsonResponse(homeWithColor(PORTAL_DEFAULT_BRAND)));
  await waitFor(() => expect(wrapper().hasAttribute('data-tenant-brand')).toBe(true));
  const style = wrapper().style;
  expect(wrapper().className).toBe('khach-brand');
  expect(style.getPropertyValue('--tenant-brand')).toBe(palette.light.brand);
  expect(style.getPropertyValue('--tenant-brand-deep')).toBe(palette.light.deep);
  expect(style.getPropertyValue('--tenant-on-brand')).toBe(palette.light.onBrand);
  expect(style.getPropertyValue('--tenant-brand-dark')).toBe(palette.dark.brand);
  expect(style.getPropertyValue('--tenant-brand-soft-dark')).toBe(palette.dark.soft);
  expect(style.getPropertyValue('--tenant-on-brand-dark')).toBe(palette.dark.onBrand);
  await waitFor(() => expect(themeColor()).toBe(palette.themeColor));
  expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
});

it('updates an existing theme-color tag instead of adding another', async () => {
  const existing = document.createElement('meta');
  existing.name = 'theme-color';
  existing.content = 'stale';
  document.head.append(existing);
  renderScope(() => jsonResponse(homeWithColor(PORTAL_DEFAULT_BRAND)));
  await waitFor(() => expect(themeColor()).toBe(brandPalette(PORTAL_DEFAULT_BRAND).themeColor));
  expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
});

it('keeps the default tokens while the portal is unavailable', async () => {
  const { fetchMock, wrapper } = renderScope(() =>
    jsonResponse(
      {
        type: 'about:blank',
        title: 'Error',
        status: 404,
        code: 'PORTAL_UNAVAILABLE',
        instance: '/portal/public/home',
        requestId: 'test-1',
      },
      404,
    ),
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(wrapper().hasAttribute('data-tenant-brand')).toBe(false);
  expect(wrapper().getAttribute('style')).toBeNull();
  expect(themeColor()).toBeNull();
});

it('keeps the default tokens for a malformed colour', async () => {
  // Without the hash the colour is not a #rrggbb value; brandPalette rejects it.
  const { fetchMock, wrapper } = renderScope(() => jsonResponse(homeWithColor('b6457f')));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(wrapper().hasAttribute('data-tenant-brand')).toBe(false);
  expect(wrapper().getAttribute('style')).toBeNull();
  expect(themeColor()).toBeNull();
});
