// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { OffersEmpty, OrdersTab, Phase2HomeRows } from '../components/orders-tab';
import { t } from '../lib/i18n';
import { ORDERS_KEY, PAYMENTS_KEY } from '../lib/portal/billing';
import { ME_KEY } from '../lib/portal/booking';
import { PortalQueryProvider, formatVnd } from '../lib/portal/public';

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

const meOk = { account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  json(
    { type: 'about:blank', title: 'Error', status, code, instance: '/x', requestId: 't' },
    status,
  );

interface Routes {
  phase2?: boolean;
  signedIn?: boolean;
  orders?: (url: URL) => Response | Promise<Response>;
  payments?: (url: URL) => Response | Promise<Response>;
  home?: () => Response | Promise<Response>;
  me?: () => Response;
}
const emptyOrders = () => json({ items: [], nextCursor: null, totalSpentVnd: 0 });
const emptyPayments = () => json({ items: [], nextCursor: null });

function stub(routes: Routes = {}) {
  const urls: string[] = [];
  const queries: URLSearchParams[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL((input as Request).url);
      urls.push(url.pathname);
      if (url.pathname.endsWith('/portal/me/orders')) {
        queries.push(url.searchParams);
        return (routes.orders ?? emptyOrders)(url);
      }
      if (url.pathname.endsWith('/portal/me/payments'))
        return (routes.payments ?? emptyPayments)(url);
      if (url.pathname.endsWith('/portal/me')) {
        if (routes.me) return routes.me();
        return routes.signedIn === false ? problem(401, 'PORTAL_SESSION_INVALID') : json(meOk);
      }
      return routes.home?.() ?? json(homeBody(routes.phase2 ?? true));
    }),
  );
  return { urls, queries };
}

const order = (over: Record<string, unknown> = {}) => ({
  id: '0199f000-0000-7000-8000-000000000a01',
  branchName: 'Cơ sở 1',
  status: 'active',
  createdAt: '2026-12-16T18:00:00.000000Z',
  totalVnd: 200000,
  items: [
    {
      id: '0199f000-0000-7000-8000-000000000b01',
      kind: 'service',
      name: 'Gội đầu',
      unitPriceVnd: 200000,
      quantity: 1,
    },
  ],
  ...over,
});
const productOrder = (over: Record<string, unknown> = {}) =>
  order({
    id: '0199f000-0000-7000-8000-000000000a03',
    totalVnd: 450000,
    items: [
      {
        id: '0199f000-0000-7000-8000-000000000b03',
        kind: 'product',
        name: 'Serum',
        unitPriceVnd: 150000,
        quantity: 3,
      },
    ],
    ...over,
  });
const payment = (over: Record<string, unknown> = {}) => ({
  id: '0199f000-0000-7000-8000-000000000c01',
  orderId: '0199f000-0000-7000-8000-000000000a01',
  branchName: 'Cơ sở 1',
  amountVnd: 100000,
  method: 'cash',
  kind: 'payment',
  createdAt: '2026-12-16T18:00:00.000000Z',
  reversed: false,
  ...over,
});

function view(client?: QueryClient) {
  const tree = <OrdersTab />;
  return render(
    client ? (
      <QueryClientProvider client={client}>{tree}</QueryClientProvider>
    ) : (
      <PortalQueryProvider>{tree}</PortalQueryProvider>
    ),
  );
}
const testClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const hit = (urls: string[], suffix: string) => urls.some((u) => u.endsWith(suffix));

it('shows three tabs, filters order lines by tab and loads payments on demand', async () => {
  const { urls, queries } = stub({
    orders: (url) => {
      if (url.searchParams.get('tab') === 'product') {
        return json({ items: [productOrder()], nextCursor: null, totalSpentVnd: 450000 });
      }
      return json({
        items: [
          order({
            totalVnd: 350000,
            items: [
              {
                id: '0199f000-0000-7000-8000-000000000b01',
                kind: 'service',
                name: 'Gội đầu',
                unitPriceVnd: 200000,
                quantity: 1,
              },
              {
                id: '0199f000-0000-7000-8000-000000000b02',
                kind: 'product',
                name: 'Tẩy da chết',
                unitPriceVnd: 150000,
                quantity: 1,
              },
            ],
          }),
        ],
        nextCursor: null,
        totalSpentVnd: 350000,
      });
    },
    payments: () => json({ items: [payment()], nextCursor: null }),
  });
  view();
  const treatment = await screen.findByRole('button', { name: 'Liệu trình' });
  const products = screen.getByRole('button', { name: 'Sản phẩm' });
  const payments = screen.getByRole('button', { name: 'Thanh toán' });
  expect(treatment.getAttribute('aria-pressed')).toBe('true');
  expect(products.getAttribute('aria-pressed')).toBe('false');
  expect(payments.getAttribute('aria-pressed')).toBe('false');
  expect(await screen.findByText(/Gội đầu 200.000 ₫/)).toBeTruthy();
  expect(screen.queryByText(/Tẩy da chết/)).toBeNull();
  expect(queries[0]?.get('tab')).toBe('treatment');
  expect(hit(urls, '/portal/me/payments')).toBe(false);

  await userEvent.click(products);
  expect(products.getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText(/Serum 150.000 ₫ × 3/)).toBeTruthy();
  expect(screen.queryByText(/Gội đầu/)).toBeNull();
  expect(queries.some((q) => q.get('tab') === 'product')).toBe(true);

  await userEvent.click(payments);
  expect(await screen.findByText('Tiền mặt')).toBeTruthy();
  expect(hit(urls, '/portal/me/payments')).toBe(true);
});

it('shows the empty message for each tab when the customer has nothing', async () => {
  stub();
  view();
  expect(await screen.findByText('Tổng chi tiêu')).toBeTruthy();
  expect(await screen.findByText('Chưa có đơn liệu trình.')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(await screen.findByText('Chưa có đơn sản phẩm.')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Chưa có thanh toán.')).toBeTruthy();
});

it('shows the server total, a cancelled order and the Vietnam date', async () => {
  stub({
    orders: () =>
      json({
        items: [
          order(),
          order({ id: '0199f000-0000-7000-8000-000000000a02', status: 'cancelled' }),
        ],
        nextCursor: null,
        totalSpentVnd: 350000,
      }),
  });
  view();
  expect(await screen.findByText('350.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(await screen.findAllByText(/17\/12\/2026 · Cơ sở 1/)).not.toHaveLength(0);
  expect(screen.getByText('Đã hủy')).toBeTruthy();
  expect(screen.getAllByText('Gội đầu 200.000 ₫')).not.toHaveLength(0);
});

it('marks a reversed payment and shows the reversal as negative money', async () => {
  stub({
    payments: () =>
      json({
        items: [
          payment({ id: '0199f000-0000-7000-8000-000000000c02', kind: 'reversal' }),
          payment({ reversed: true }),
        ],
        nextCursor: null,
      }),
  });
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Hoàn tác thu')).toBeTruthy();
  expect(screen.getByText('Đã hoàn tác')).toBeTruthy();
  const negative = screen.getByText(formatVnd(-100000));
  expect(negative.className).toContain('khach-money-neg');
});

it('labels cash, transfer and card payments and a nameless package line', async () => {
  stub({
    orders: () =>
      json({
        items: [
          order({
            items: [
              {
                id: '0199f000-0000-7000-8000-000000000b02',
                kind: 'package',
                name: null,
                unitPriceVnd: 1000,
                quantity: 1,
              },
            ],
          }),
        ],
        nextCursor: null,
        totalSpentVnd: 1000,
      }),
    payments: () =>
      json({
        items: ['cash', 'transfer', 'card'].map((method, i) =>
          payment({ id: `0199f000-0000-7000-8000-00000000d0${i}`, method }),
        ),
        nextCursor: null,
      }),
  });
  view();
  expect(await screen.findByText(/Gói liệu trình/)).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Tiền mặt')).toBeTruthy();
  expect(screen.getByText('Chuyển khoản')).toBeTruthy();
  expect(screen.getByText('Thẻ')).toBeTruthy();
});

it('loads the next page with the cursor and hides the button at the end', async () => {
  const { queries } = stub({
    orders: (url) =>
      url.searchParams.get('cursor') === 'c1'
        ? json({
            items: [order({ id: '0199f000-0000-7000-8000-000000000a09', branchName: 'Cơ sở 2' })],
            nextCursor: null,
            totalSpentVnd: 350000,
          })
        : json({ items: [order()], nextCursor: 'c1', totalSpentVnd: 350000 }),
  });
  view();
  const more = await screen.findByRole('button', { name: 'Tải thêm' });
  await userEvent.click(more);
  expect(await screen.findByText(/Cơ sở 2/)).toBeTruthy();
  expect(screen.getByText(/Cơ sở 1/)).toBeTruthy();
  expect(queries.some((q) => q.get('cursor') === 'c1')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
});

it('shows an alert with retry when orders fail while payments still render', async () => {
  stub({
    orders: () => problem(500, 'INTERNAL'),
    payments: () => json({ items: [payment()], nextCursor: null }),
  });
  view(testClient());
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Tiền mặt')).toBeTruthy();
});

it('shows the network message when fetch throws', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL((input as Request).url);
      if (url.pathname.endsWith('/portal/me/orders')) throw new TypeError('offline');
      if (url.pathname.endsWith('/portal/me/payments')) return emptyPayments();
      if (url.pathname.endsWith('/portal/me')) return json(meOk);
      return json(homeBody(true));
    }),
  );
  view(testClient());
  expect(await screen.findByText(t('errors.network'))).toBeTruthy();
});

it('goes back to sign-in when orders answer 401', async () => {
  let meCalls = 0;
  stub({
    orders: () => problem(401, 'PORTAL_SESSION_INVALID'),
    me: () => {
      meCalls += 1;
      return meCalls === 1 ? json(meOk) : problem(401, 'PORTAL_SESSION_INVALID');
    },
  });
  view(testClient());
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
  expect(meCalls).toBeGreaterThan(1);
});

it('refreshes the flag when orders answer 404 and shows not found once it is off', async () => {
  let homeCalls = 0;
  stub({
    orders: () => problem(404, 'NOT_FOUND'),
    home: () => {
      homeCalls += 1;
      return json(homeBody(homeCalls === 1));
    },
  });
  view(testClient());
  expect(await screen.findByText('Không tìm thấy trang')).toBeTruthy();
  expect(homeCalls).toBeGreaterThan(1);
});

it('shows the unavailable notice when orders answer PORTAL_UNAVAILABLE', async () => {
  stub({ orders: () => problem(404, 'PORTAL_UNAVAILABLE') });
  view(testClient());
  expect(await screen.findByText(t('unavailable.title'))).toBeTruthy();
});

it('drops orders and payments data when the me cache is removed', async () => {
  stub({
    orders: () => json({ items: [order()], nextCursor: null, totalSpentVnd: 350000 }),
    payments: () => json({ items: [payment()], nextCursor: null }),
  });
  const client = testClient();
  view(client);
  await screen.findByText('350.000 ₫', { selector: 'dd' });
  await userEvent.click(screen.getByRole('button', { name: 'Thanh toán' }));
  await screen.findByText('Tiền mặt');
  expect(client.getQueryData([...ORDERS_KEY, 'treatment'])).toBeDefined();
  expect(client.getQueryData(PAYMENTS_KEY)).toBeDefined();
  cleanup();
  client.removeQueries({ queryKey: ME_KEY });
  expect(client.getQueryData([...ORDERS_KEY, 'treatment'])).toBeUndefined();
  expect(client.getQueryData(PAYMENTS_KEY)).toBeUndefined();
});

it('shows not found and never fetches me, orders or payments when the flag is off', async () => {
  const { urls } = stub({ phase2: false });
  view();
  expect(await screen.findByText('Không tìm thấy trang')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Trang chủ' }).getAttribute('href')).toBe('/');
  expect(hit(urls, '/portal/me')).toBe(false);
  expect(hit(urls, '/portal/me/orders')).toBe(false);
  expect(hit(urls, '/portal/me/payments')).toBe(false);
});

it('shows no total and calls no orders while the flag is loading', () => {
  const { urls } = stub({ home: () => new Promise<Response>(() => {}) });
  view();
  expect(screen.queryByText('Tổng chi tiêu')).toBeNull();
  expect(hit(urls, '/portal/me/orders')).toBe(false);
});

it('asks a guest to sign in and never fetches orders', async () => {
  const { urls } = stub({ signedIn: false });
  view();
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đăng nhập' }).getAttribute('href')).toBe(
    '/dang-nhap?tiep-tuc=/don-hang',
  );
  expect(hit(urls, '/portal/me/orders')).toBe(false);
  expect(hit(urls, '/portal/me/payments')).toBe(false);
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
