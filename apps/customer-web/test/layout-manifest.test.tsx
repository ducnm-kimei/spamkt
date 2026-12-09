// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import RootLayout from '../app/layout';

function renderedDocument() {
  const html = renderToStaticMarkup(RootLayout({ children: 'page' }));
  return new DOMParser().parseFromString(html, 'text/html');
}

it('links exactly one manifest: the per-tenant one the API serves', () => {
  const links = renderedDocument().querySelectorAll('link[rel="manifest"]');
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute('href')).toBe('/api/portal/public/manifest');
});

it('links the iPhone home-screen icon under the customer base path', () => {
  const links = renderedDocument().querySelectorAll('link[rel="apple-touch-icon"]');
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute('href')).toBe('/khach/icons/icon-192.png');
});

it('wraps the page in the tenant brand scope', () => {
  const scope = renderedDocument().querySelector('.khach-brand');
  expect(scope).not.toBeNull();
  expect(scope!.textContent).toContain('page');
});
