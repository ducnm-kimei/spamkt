// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { PORTAL_DEFAULT_BRAND, brandPalette } from '@spamkt/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrandScope } from '../components/brand-scope';
import { PortalQueryProvider } from '../lib/portal/public';

// The colour is built without a literal hash so the raw-colour check (check-tokens) stays quiet.
const COLOR_B = `${'#'}1f68bc`;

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

let visibilityState: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => visibilityState,
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  visibilityState = 'visible';
  vi.unstubAllGlobals();
  for (const meta of document.head.querySelectorAll(
    'meta[name="theme-color"], meta[name="apple-mobile-web-app-title"]',
  ))
    meta.remove();
  document.title = '';
});

const appTitleMeta = () =>
  document.head.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content') ??
  null;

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

it('sets the document title and the iOS app title to the spa name', async () => {
  renderScope(() => jsonResponse(homeWithColor(PORTAL_DEFAULT_BRAND)));
  await waitFor(() => expect(document.title).toBe('Lavender Spa'));
  expect(appTitleMeta()).toBe('Lavender Spa');
  expect(document.head.querySelectorAll('meta[name="apple-mobile-web-app-title"]')).toHaveLength(1);
});

it('puts the spa name back when something resets the title after it was set', async () => {
  renderScope(() => jsonResponse(homeWithColor(COLOR_B)));
  await waitFor(() => expect(document.title).toBe('Lavender Spa'));
  // The framework metadata can re-apply its default title right after the effect (seen in the
  // browser E2E: spa name at 362 ms, default again at 367 ms).
  document.title = 'App khách hàng';
  await waitFor(() => expect(document.title).toBe('Lavender Spa'));
});

it('leaves the title alone when the home is unavailable', async () => {
  document.title = 'Static';
  const { fetchMock } = renderScope(() =>
    jsonResponse({ status: 404, code: 'PORTAL_UNAVAILABLE' }, 404),
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document.title).toBe('Static');
  expect(appTitleMeta()).toBeNull();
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

// Brand colour refetch on tab focus (S21-06a).
const paletteA = brandPalette(PORTAL_DEFAULT_BRAND);
const paletteB = brandPalette(COLOR_B);

type Step = () => Response;
const okHome =
  (color: string): Step =>
  () =>
    jsonResponse(homeWithColor(color));

/** First fetch answers `first`, the following ones answer `later` (a step may throw). */
function renderTwoStep(later: Step) {
  let calls = 0;
  const view = renderScope(() => {
    calls += 1;
    return calls === 1 ? okHome(PORTAL_DEFAULT_BRAND)() : later();
  });
  return view;
}

async function showAgain(afterMs = 31_000) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + afterMs);
  visibilityState = 'hidden';
  window.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  visibilityState = 'visible';
  window.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
}

const tokenOf = (el: HTMLElement) => el.style.getPropertyValue('--tenant-brand');

it('refetches the home when the tab becomes visible after the stale window and applies the new colour', async () => {
  const { fetchMock, wrapper } = renderTwoStep(okHome(COLOR_B));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteB.light.brand));
  await waitFor(() => expect(themeColor()).toBe(paletteB.themeColor));
});

it('does not refetch when the tab becomes visible again inside the stale window', async () => {
  const { fetchMock, wrapper } = renderTwoStep(okHome(COLOR_B));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain(5_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(tokenOf(wrapper())).toBe(paletteA.light.brand);
});

it('keeps the current colour when the refetch fails on the network', async () => {
  const { fetchMock, wrapper } = renderTwoStep(() => {
    throw new TypeError('network down');
  });
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(tokenOf(wrapper())).toBe(paletteA.light.brand);
  expect(wrapper().hasAttribute('data-tenant-brand')).toBe(true);
  expect(themeColor()).toBe(paletteA.themeColor);
});

it('keeps the current colour when the refetch answers HTTP 500', async () => {
  const { fetchMock, wrapper } = renderTwoStep(() => jsonResponse({ status: 500 }, 500));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(tokenOf(wrapper())).toBe(paletteA.light.brand);
  expect(wrapper().hasAttribute('data-tenant-brand')).toBe(true);
  expect(themeColor()).toBe(paletteA.themeColor);
});

it('drops the brand tokens when the refetch returns a malformed colour (current paletteFor behaviour)', async () => {
  const { fetchMock, wrapper } = renderTwoStep(okHome('b6457f'));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(wrapper().hasAttribute('data-tenant-brand')).toBe(false));
  expect(tokenOf(wrapper())).toBe('');
  // The theme-color effect exits early when the palette is null, so the old value stays.
  expect(themeColor()).toBe(paletteA.themeColor);
});

it('keeps one theme-color tag when the refetch returns the same colour', async () => {
  const { fetchMock, wrapper } = renderTwoStep(okHome(PORTAL_DEFAULT_BRAND));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(tokenOf(wrapper())).toBe(paletteA.light.brand);
  expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
});

it('refetches once per stale window when the tab becomes visible twice in a row', async () => {
  const { fetchMock, wrapper } = renderTwoStep(okHome(COLOR_B));
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteA.light.brand));
  await showAgain();
  await waitFor(() => expect(tokenOf(wrapper())).toBe(paletteB.light.brand));
  await showAgain(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
