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
const pkg = {
  id: uid(3),
  name: 'Gói Da',
  description: null,
  imageUrl: null,
  items: [{ serviceName: 'Facial', sessionsIncluded: 3 }],
};

function stub(
  products: () => Response,
  packages: () => Response = () => json({ packages: [] }),
  homeBody: () => Response = () => json(home),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/portal/public/home')) return homeBody();
      if (url.endsWith('/portal/public/packages')) return packages();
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
const noProducts = () => json({ products: [] });
const emptyHome = () => json({ spa: home.spa, branches: [], serviceGroups: [] });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('always shows all four filter chips in order once loaded', async () => {
  stub(noProducts);
  show();
  const chips = await screen.findAllByRole('button');
  expect(chips.map((chip) => chip.textContent)).toEqual([
    'Tất cả',
    'Gói dịch vụ',
    'Dịch vụ',
    'Sản phẩm',
  ]);
  expect(chips.every((chip) => chip.getAttribute('type') === 'button')).toBe(true);
});

it('marks only the selected chip as pressed', async () => {
  stub(noProducts);
  show();
  await screen.findByRole('button', { name: 'Tất cả' });
  const pressed = (name: string) =>
    screen.getByRole('button', { name }).getAttribute('aria-pressed');
  expect(pressed('Tất cả')).toBe('true');
  expect(pressed('Gói dịch vụ')).toBe('false');
  expect(pressed('Dịch vụ')).toBe('false');
  expect(pressed('Sản phẩm')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'Dịch vụ' }));
  expect(pressed('Tất cả')).toBe('false');
  expect(pressed('Gói dịch vụ')).toBe('false');
  expect(pressed('Dịch vụ')).toBe('true');
  expect(pressed('Sản phẩm')).toBe('false');
});

it('says so when the selected products tab is empty', async () => {
  stub(noProducts);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Sản phẩm' }));
  expect(screen.getByText('Spa chưa công bố sản phẩm nào.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Facial' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Sản phẩm' })).toBeNull();
});

it('says so when the selected packages tab is empty', async () => {
  stub(noProducts);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Gói dịch vụ' }));
  expect(screen.getByText('Spa chưa công bố gói dịch vụ nào.')).toBeTruthy();
});

it('says so, announced as a status, when the selected services tab is empty', async () => {
  stub(
    () => json({ products: [product] }),
    () => json({ packages: [pkg] }),
    emptyHome,
  );
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Dịch vụ' }));
  expect(screen.getByText('Spa chưa công bố dịch vụ nào.')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Spa chưa công bố dịch vụ nào.');
  expect(screen.queryByRole('heading', { name: 'Gói dịch vụ' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Sản phẩm' })).toBeNull();
});

it('on "Tất cả" keeps only sections with data, without empty text', async () => {
  stub(noProducts);
  show();
  expect(await screen.findByRole('heading', { name: 'Dịch vụ' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Facial' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Gói dịch vụ' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Sản phẩm' })).toBeNull();
  expect(screen.queryByText('Spa chưa công bố gói dịch vụ nào.')).toBeNull();
  expect(screen.queryByText('Spa chưa công bố dịch vụ nào.')).toBeNull();
  expect(screen.queryByText('Spa chưa công bố sản phẩm nào.')).toBeNull();
  expect(screen.queryByText('Spa chưa công bố dịch vụ hay sản phẩm nào.')).toBeNull();
});

it('shows the product details on its tab and every heading on "Tất cả"', async () => {
  stub(
    () => json({ products: [product] }),
    () => json({ packages: [pkg] }),
  );
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Sản phẩm' }));
  expect(screen.getByText('Serum')).toBeTruthy();
  expect(screen.getByText('Đơn vị: chai')).toBeTruthy();
  expect(screen.getByText('Giá tham khảo 250.000 ₫')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Facial' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Tất cả' }));
  expect(screen.getByRole('heading', { name: 'Gói dịch vụ' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Dịch vụ' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Sản phẩm' })).toBeTruthy();
  expect(screen.getByText('Gói Da')).toBeTruthy();
});

it('keeps the retry card instead of an empty message when a section fails', async () => {
  stub(() => json({}, 400));
  show();
  expect(await screen.findByRole('link', { name: 'Facial' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(screen.queryByText('Spa chưa công bố sản phẩm nào.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('shows the generic empty message and all chips when nothing is published', async () => {
  stub(noProducts, () => json({ packages: [] }), emptyHome);
  show();
  expect(await screen.findByText('Spa chưa công bố dịch vụ hay sản phẩm nào.')).toBeTruthy();
  expect(await screen.findAllByRole('button')).toHaveLength(4);
  expect(screen.queryByRole('link', { name: 'Đặt lịch' })).toBeNull();
});

it('offers "Đặt lịch" when any section has data', async () => {
  stub(noProducts);
  show();
  const cta = await screen.findByRole('link', { name: 'Đặt lịch' });
  expect(cta.getAttribute('href')).toBe('/dat-lich');
});
