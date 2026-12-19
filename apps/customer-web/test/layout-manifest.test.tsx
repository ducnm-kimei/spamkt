// @vitest-environment jsdom
import { brandIconPath } from '@spamkt/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import RootLayout from '../app/layout';

const VERSION = '0123456789abcdef0123';
const state = vi.hoisted(() => ({
  host: null as string | null,
  info: null as {
    name: string | null;
    brandColor: string | null;
    iconVersion: string | null;
  } | null,
}));

vi.mock('next/headers', () => ({
  headers: async () => {
    const h = new Headers();
    if (state.host !== null) h.set('host', state.host);
    return h;
  },
}));
vi.mock('../lib/brand-info.server', () => ({
  getBrandInfo: async () => state.info,
}));

async function renderedDocument() {
  const html = renderToStaticMarkup(await RootLayout({ children: 'page' }));
  return new DOMParser().parseFromString(html, 'text/html');
}

beforeEach(() => {
  state.host = 'a.spa.localhost';
  state.info = { name: 'Demo', brandColor: null, iconVersion: VERSION };
});

it('links exactly one manifest: the per-tenant one the API serves', async () => {
  const doc = await renderedDocument();
  const links = doc.querySelectorAll('link[rel="manifest"]');
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute('href')).toBe('/api/portal/public/manifest');
});

it('links versioned iPhone home-screen and tab icons from the brand route', async () => {
  const doc = await renderedDocument();
  const apple = doc.querySelectorAll('link[rel="apple-touch-icon"]');
  expect(apple).toHaveLength(1);
  expect(apple[0]!.getAttribute('href')).toBe(brandIconPath('apple-touch-icon-180', VERSION));
  const icon = doc.querySelectorAll('link[rel="icon"]');
  expect(icon).toHaveLength(1);
  expect(icon[0]!.getAttribute('href')).toBe(brandIconPath('favicon-32', VERSION));
  expect(apple[0]!.getAttribute('href')).toContain(`?v=${VERSION}`);
});

it('falls back to the unversioned brand route when the default brand applies', async () => {
  state.info = null;
  const doc = await renderedDocument();
  expect(doc.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href')).toBe(
    brandIconPath('apple-touch-icon-180', null),
  );
  expect(doc.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe(
    brandIconPath('favicon-32', null),
  );
});

it('wraps the page in the tenant brand scope', async () => {
  const doc = await renderedDocument();
  const scope = doc.querySelector('.khach-brand');
  expect(scope).not.toBeNull();
  expect(scope!.textContent).toContain('page');
});
