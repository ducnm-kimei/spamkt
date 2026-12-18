// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { OffersEmpty, OrdersTab, Phase2HomeRows } from '../components/orders-tab';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/don-hang' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const homeBody = (phase2: boolean) => ({
  spa: {
    displayName: 'Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: true,
    termsVersion: null,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
  features: { phase2 },
});

function stub(phase2: boolean, signedIn: boolean) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL((input as Request).url);
      urls.push(url.pathname);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.pathname.endsWith('/portal/me')) {
        return signedIn
          ? json({ account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null })
          : json({ status: 401, code: 'UNAUTHENTICATED', title: 'Error' }, 401);
      }
      return json(homeBody(phase2));
    }),
  );
  return urls;
}

const view = () =>
  render(
    <PortalQueryProvider>
      <OrdersTab />
    </PortalQueryProvider>,
  );

it('shows an empty skeleton to a signed-in customer and fetches nothing else', async () => {
  const urls = stub(true, true);
  const { container } = view();
  expect(await screen.findByText('Tổng chi tiêu')).toBeTruthy();
  expect(screen.getByText('—')).toBeTruthy();
  const packages = screen.getByRole('button', { name: 'Gói dịch vụ' });
  const products = screen.getByRole('button', { name: 'Sản phẩm' });
  expect(packages.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Chưa có đơn gói dịch vụ.')).toBeTruthy();
  await userEvent.click(products);
  expect(products.getAttribute('aria-pressed')).toBe('true');
  expect(packages.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByText('Chưa có đơn sản phẩm.')).toBeTruthy();
  expect(container.textContent).not.toMatch(/\d/);
  expect(urls.every((u) => u.endsWith('/portal/public/home') || u.endsWith('/portal/me'))).toBe(
    true,
  );
});

it('shows not found and never fetches me when the flag is off', async () => {
  const urls = stub(false, true);
  view();
  expect(await screen.findByText('Không tìm thấy trang')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Trang chủ' }).getAttribute('href')).toBe('/');
  expect(urls.some((u) => u.endsWith('/portal/me'))).toBe(false);
});

it('asks a guest to sign in', async () => {
  stub(true, false);
  view();
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đăng nhập' }).getAttribute('href')).toBe(
    '/dang-nhap?tiep-tuc=/don-hang',
  );
});

it('renders the empty member rows without figures', () => {
  const { container } = render(<Phase2HomeRows />);
  expect(screen.getAllByText('—')).toHaveLength(3);
  expect(screen.getByText('Hạng thành viên: —')).toBeTruthy();
  expect(container.textContent).not.toMatch(/\d/);
});

it('renders the empty offers section', () => {
  render(<OffersEmpty />);
  expect(screen.getByText('Chưa có ưu đãi.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Ưu đãi dành riêng cho bạn' })).toBeTruthy();
});
