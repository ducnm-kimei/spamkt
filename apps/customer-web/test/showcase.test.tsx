// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Showcase } from '../components/showcase';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/gioi-thieu' }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const home = {
  spa: { displayName: 'Spa An', logoUrl: null },
  branches: [],
  serviceGroups: [
    { category: 'Da', services: [{ id: uid(1), name: 'Facial', durationMinutes: 60 }] },
  ],
};
const product = {
  id: uid(2),
  name: 'Serum',
  category: null,
  unit: 'chai',
  description: null,
  referencePriceVnd: 250000,
};

function stub(products: () => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/portal/public/home')) return json(home);
      if (url.endsWith('/portal/public/packages')) return json({ packages: [] });
      if (url.endsWith('/portal/public/products')) return products();
      return json({}, 401);
    }),
  );
}
const show = () =>
  render(
    <PortalQueryProvider>
      <Showcase />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('lists what is published and filters by kind', async () => {
  stub(() => json({ products: [product] }));
  show();
  expect(await screen.findByText('Serum')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Facial' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Gói dịch vụ' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(screen.queryByRole('link', { name: 'Facial' })).toBeNull();
  expect(screen.getByText('Serum')).toBeTruthy();
});

it('keeps the other sections and offers a retry when one fails', async () => {
  stub(() => json({}, 400));
  show();
  expect(await screen.findByRole('link', { name: 'Facial' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});
