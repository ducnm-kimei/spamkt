// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { OffersEmpty, OrdersTab, Phase2HomeRows } from '../components/orders-tab';
import { t } from '../lib/i18n';
import {
  BALANCE_HISTORY_KEY,
  ORDERS_KEY,
  PAYMENTS_KEY,
  TREATMENT_HISTORY_KEY,
} from '../lib/portal/billing';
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
  treatment?: (url: URL) => Response | Promise<Response>;
  orders?: (url: URL) => Response | Promise<Response>;
  payments?: (url: URL) => Response | Promise<Response>;
  balanceHistory?: (url: URL) => Response | Promise<Response>;
  home?: () => Response | Promise<Response>;
  me?: () => Response;
}
const emptyTreatment = () =>
  json({
    items: [],
    nextCursor: null,
    totalSpentVnd: 0,
    creditAvailableVnd: 0,
    cashCreditVnd: 0,
    grantCreditVnd: 0,
  });
const emptyOrders = () =>
  json({
    items: [],
    nextCursor: null,
    totalSpentVnd: 0,
    creditAvailableVnd: 0,
    cashCreditVnd: 0,
    grantCreditVnd: 0,
  });
const emptyPayments = () => json({ items: [], nextCursor: null });

function stub(routes: Routes = {}) {
  const urls: string[] = [];
  const historyQueries: URLSearchParams[] = [];
  const queries: URLSearchParams[] = [];
  const paymentQueries: URLSearchParams[] = [];
  const balanceQueries: URLSearchParams[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL((input as Request).url);
      urls.push(url.pathname);
      if (url.pathname.endsWith('/portal/me/treatment-history')) {
        historyQueries.push(url.searchParams);
        return (routes.treatment ?? emptyTreatment)(url);
      }
      if (url.pathname.endsWith('/portal/me/orders')) {
        queries.push(url.searchParams);
        return (routes.orders ?? emptyOrders)(url);
      }
      if (url.pathname.endsWith('/portal/me/balance-history')) {
        balanceQueries.push(url.searchParams);
        return (routes.balanceHistory ?? emptyPayments)(url);
      }
      if (url.pathname.endsWith('/portal/me/payments')) {
        paymentQueries.push(url.searchParams);
        return (routes.payments ?? emptyPayments)(url);
      }
      if (url.pathname.endsWith('/portal/me')) {
        if (routes.me) return routes.me();
        return routes.signedIn === false ? problem(401, 'PORTAL_SESSION_INVALID') : json(meOk);
      }
      return routes.home?.() ?? json(homeBody(routes.phase2 ?? true));
    }),
  );
  return { urls, historyQueries, queries, paymentQueries, balanceQueries };
}

const packageEntry = (over: Record<string, unknown> = {}) => ({
  id: '0199f000-0000-7000-8000-000000000e01',
  kind: 'package',
  name: 'Trị mụn 10 buổi',
  branchName: 'Cơ sở 1',
  at: '2026-12-16T18:00:00.000000Z',
  priceVnd: 9000000,
  status: 'active',
  packageId: '0199f000-0000-7000-8000-000000000c01',
  ...over,
});
const appointmentEntry = (over: Record<string, unknown> = {}) => ({
  id: '0199f000-0000-7000-8000-000000000e02',
  kind: 'appointment',
  name: 'Facial',
  branchName: 'Cơ sở 1',
  at: '2026-12-18T03:00:00.000000Z',
  priceVnd: null,
  status: 'completed',
  packageId: null,
  ...over,
});
const order = (over: Record<string, unknown> = {}) => ({
  id: '0199f000-0000-7000-8000-000000000a01',
  branchName: 'Cơ sở 1',
  status: 'active',
  createdAt: '2026-12-16T18:00:00.000000Z',
  totalVnd: 200000,
  paidVnd: 0,
  remainingVnd: 200000,
  payments: [],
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
    paidVnd: 0,
    remainingVnd: 450000,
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
  orderItems: [],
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

it('shows five tabs and loads treatment history, products, payment tree and payment history on demand', async () => {
  const { urls, historyQueries, queries, paymentQueries } = stub({
    treatment: () =>
      json({
        items: [packageEntry(), appointmentEntry()],
        nextCursor: null,
        totalSpentVnd: 9000000,
        creditAvailableVnd: 5000000,
        cashCreditVnd: 5000000,
        grantCreditVnd: 0,
      }),
    orders: (url) => {
      if (url.searchParams.get('tab') === 'product') {
        return json({
          items: [productOrder()],
          nextCursor: null,
          totalSpentVnd: 9000000,
          creditAvailableVnd: 5000000,
          cashCreditVnd: 5000000,
          grantCreditVnd: 0,
        });
      }
      const pay = payment({ method: 'transfer', amountVnd: 500000, orderItems: [] });
      return json({
        items: [
          order({
            totalVnd: 900000,
            paidVnd: 500000,
            remainingVnd: 400000,
            payments: [pay],
          }),
          productOrder(),
        ],
        nextCursor: null,
        totalSpentVnd: 9000000,
        creditAvailableVnd: 5000000,
        cashCreditVnd: 5000000,
        grantCreditVnd: 0,
      });
    },
    payments: () =>
      json({
        items: [
          payment({
            method: 'cash',
            amountVnd: 100000,
            orderItems: [{ kind: 'package', name: 'Trị mụn 10 buổi', quantity: 1 }],
          }),
        ],
        nextCursor: null,
      }),
  });
  view();
  const treatment = await screen.findByRole('button', { name: 'Liệu trình' });
  const products = screen.getByRole('button', { name: 'Sản phẩm' });
  const paymentTab = screen.getByRole('button', { name: 'Thanh toán' });
  const historyTab = screen.getByRole('button', { name: 'Lịch sử thu tiền' });
  expect(treatment.getAttribute('aria-pressed')).toBe('true');
  expect(products.getAttribute('aria-pressed')).toBe('false');
  expect(paymentTab.getAttribute('aria-pressed')).toBe('false');
  expect(historyTab.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Lịch sử số dư' }).getAttribute('aria-pressed')).toBe(
    'false',
  );

  expect(await screen.findByText(/Trị mụn 10 buổi 9\.000\.000 ₫/)).toBeTruthy();
  expect(await screen.findByText(/Facial/)).toBeTruthy();
  expect(screen.getByText('Đã làm')).toBeTruthy();
  expect(screen.getByText('Tổng chi tiêu')).toBeTruthy();
  expect(screen.getByText('Số dư')).toBeTruthy();
  expect(screen.getByText('9.000.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText('5.000.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(historyQueries[0]?.has('cursor')).toBe(false);
  expect(hit(urls, '/portal/me/orders')).toBe(false);
  expect(hit(urls, '/portal/me/payments')).toBe(false);

  await userEvent.click(products);
  expect(products.getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText(/Serum 150\.000 ₫ × 3/)).toBeTruthy();
  expect(screen.queryByText(/Gội đầu/)).toBeNull();
  expect(queries.some((q) => q.get('tab') === 'product')).toBe(true);
  expect(screen.getByText('9.000.000 ₫', { selector: 'dd' })).toBeTruthy();

  await userEvent.click(paymentTab);
  expect(paymentTab.getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText('Thanh toán một phần')).toBeTruthy();
  expect(screen.getByText('Đã thanh toán 500.000 ₫')).toBeTruthy();
  expect(screen.getByText('Còn nợ 400.000 ₫')).toBeTruthy();
  expect(screen.getByText('Chuyển khoản')).toBeTruthy();
  expect(screen.getByText('Gội đầu 200.000 ₫')).toBeTruthy();
  expect(screen.getByText('Serum 150.000 ₫ × 3')).toBeTruthy();
  expect(queries.some((q) => q.get('tab') === null)).toBe(true);
  expect(hit(urls, '/portal/me/payments')).toBe(false);

  await userEvent.click(historyTab);
  expect(historyTab.getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText('Tiền mặt')).toBeTruthy();
  expect(screen.getByText('Cho: Trị mụn 10 buổi')).toBeTruthy();
  expect(paymentQueries.length).toBeGreaterThan(0);
});

it('shows the empty message for each tab when the customer has nothing', async () => {
  stub();
  view();
  expect(await screen.findByText('Tổng chi tiêu')).toBeTruthy();
  expect(screen.getByText('Số dư')).toBeTruthy();
  expect(screen.getAllByText('—', { selector: 'dd' })).toHaveLength(2);
  expect(await screen.findByText('Chưa có lịch sử liệu trình.')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(await screen.findByText('Chưa có đơn sản phẩm.')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Chưa có thanh toán.')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Lịch sử thu tiền' }));
  expect(await screen.findByText('Chưa có lịch sử thu tiền.')).toBeTruthy();
});

it('keeps the total shown while the product tab loads and the tab changes', async () => {
  let resolveProduct!: (response: Response) => void;
  const productPromise = new Promise<Response>((resolve) => {
    resolveProduct = resolve;
  });
  stub({
    treatment: () =>
      json({
        items: [packageEntry()],
        nextCursor: null,
        totalSpentVnd: 1000000,
        creditAvailableVnd: 250000,
        cashCreditVnd: 250000,
        grantCreditVnd: 0,
      }),
    orders: () => productPromise,
  });
  view();
  expect(await screen.findByText('1.000.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText('250.000 ₫', { selector: 'dd' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(screen.getByText('1.000.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText('250.000 ₫', { selector: 'dd' })).toBeTruthy();
  resolveProduct(
    json({
      items: [],
      nextCursor: null,
      totalSpentVnd: 1000000,
      creditAvailableVnd: 250000,
      cashCreditVnd: 250000,
      grantCreditVnd: 0,
    }),
  );
  expect(await screen.findByText('Chưa có đơn sản phẩm.')).toBeTruthy();
  expect(screen.getByText('1.000.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText('250.000 ₫', { selector: 'dd' })).toBeTruthy();
});

it('filters product lines of a mixed order and keeps cancelled orders and Vietnam dates', async () => {
  stub({
    orders: () =>
      json({
        items: [
          order({
            id: '0199f000-0000-7000-8000-000000000a05',
            totalVnd: 650000,
            items: [
              {
                id: '0199f000-0000-7000-8000-000000000b05',
                kind: 'service',
                name: 'Gội đầu',
                unitPriceVnd: 200000,
                quantity: 1,
              },
              {
                id: '0199f000-0000-7000-8000-000000000b06',
                kind: 'product',
                name: 'Serum',
                unitPriceVnd: 150000,
                quantity: 3,
              },
            ],
          }),
          productOrder({
            id: '0199f000-0000-7000-8000-000000000a06',
            status: 'cancelled',
            branchName: 'Cơ sở 2',
          }),
        ],
        nextCursor: null,
        totalSpentVnd: 650000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
  });
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Sản phẩm' }));
  expect(await screen.findAllByText(/17\/12\/2026 · Cơ sở 1/)).not.toHaveLength(0);
  expect(screen.getAllByText('450.000 ₫')).toHaveLength(2);
  expect(screen.queryByText(/Gội đầu/)).toBeNull();
  expect(screen.getByText('Đã hủy')).toBeTruthy();
});

it('renders the payment tree states, linked payments and reversal marks', async () => {
  const paidPayment = payment({ id: '0199f000-0000-7000-8000-000000000c02', amountVnd: 100000 });
  stub({
    orders: () =>
      json({
        items: [
          order({
            id: '0199f000-0000-7000-8000-000000000a07',
            totalVnd: 100000,
            paidVnd: 100000,
            remainingVnd: 0,
            payments: [{ ...paidPayment, reversed: true }],
          }),
          order({
            id: '0199f000-0000-7000-8000-000000000a08',
            totalVnd: 100000,
            paidVnd: 105000,
            remainingVnd: -5000,
          }),
          order({
            id: '0199f000-0000-7000-8000-000000000a09',
            status: 'cancelled',
            totalVnd: 100000,
            paidVnd: 50000,
            remainingVnd: 0,
            payments: [payment({ amountVnd: 50000, method: 'credit', kind: 'credit' })],
          }),
        ],
        nextCursor: null,
        totalSpentVnd: 200000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
  });
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Thanh toán' }));
  expect(await screen.findByText('Đã thanh toán đủ')).toBeTruthy();
  expect(screen.getByText('Thu thừa')).toBeTruthy();
  expect(screen.getByText('Thu thừa 5.000 ₫')).toBeTruthy();
  expect(screen.getByText('Đã hoàn tác')).toBeTruthy();
  expect(screen.getByText('Trừ số dư')).toBeTruthy();
  expect(screen.getAllByText('Đã hủy').length).toBeGreaterThan(0);
  expect(screen.getByText('Đã thanh toán 50.000 ₫')).toBeTruthy();
});

it('labels payment history methods, order items, general payments and reversals', async () => {
  stub({
    payments: () =>
      json({
        items: [
          payment({
            id: '0199f000-0000-7000-8000-000000000c03',
            kind: 'reversal',
            method: 'transfer',
            amountVnd: 100000,
            orderItems: [{ kind: 'service', name: 'Facial', quantity: 1 }],
          }),
          payment({
            id: '0199f000-0000-7000-8000-000000000c04',
            orderId: null,
            method: 'transfer',
            amountVnd: 50000,
            orderItems: [],
          }),
          payment({
            id: '0199f000-0000-7000-8000-000000000c05',
            method: 'card',
            amountVnd: 150000,
            reversed: true,
            orderItems: [
              { kind: 'package', name: 'Chăm sóc da', quantity: 1 },
              { kind: 'product', name: 'Serum', quantity: 2 },
            ],
          }),
          payment({
            id: '0199f000-0000-7000-8000-000000000c06',
            method: 'credit',
            kind: 'credit',
            amountVnd: 400000,
          }),
        ],
        nextCursor: null,
      }),
  });
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Lịch sử thu tiền' }));
  expect(await screen.findByText('Hoàn tác thu')).toBeTruthy();
  expect(screen.getByText('Cho: Facial')).toBeTruthy();
  expect(screen.getByText(formatVnd(-100000))).toBeTruthy();
  expect(screen.getByText(formatVnd(-100000)).className).toContain('khach-money-neg');
  expect(screen.getByText('Trả chung')).toBeTruthy();
  expect(screen.getByText('Thẻ')).toBeTruthy();
  expect(screen.getByText('Chuyển khoản')).toBeTruthy();
  expect(screen.getByText('Cho: Chăm sóc da, Serum × 2')).toBeTruthy();
  expect(screen.getByText('Đã hoàn tác')).toBeTruthy();
  expect(screen.queryByText('Trừ số dư')).toBeNull();
  expect(screen.queryByText(formatVnd(400000))).toBeNull();
});

it('labels a nameless package entry with its fallback and shows cancelled packages', async () => {
  stub({
    treatment: () =>
      json({
        items: [
          packageEntry({ id: '0199f000-0000-7000-8000-000000000e03', name: null }),
          packageEntry({
            id: '0199f000-0000-7000-8000-000000000e04',
            name: 'Gói 5 buổi',
            status: 'cancelled',
          }),
        ],
        nextCursor: null,
        totalSpentVnd: 9000000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
  });
  view();
  expect(await screen.findByText(/Gói liệu trình 9\.000\.000 ₫/)).toBeTruthy();
  expect(screen.getByText('Gói 5 buổi 9.000.000 ₫')).toBeTruthy();
  expect(screen.getByText('Đã hủy')).toBeTruthy();
});

it('opens the usage history of a package, not of a single visit', async () => {
  stub({
    treatment: () =>
      json({
        items: [packageEntry(), appointmentEntry()],
        nextCursor: null,
        totalSpentVnd: 0,
      }),
  });
  view();
  const link = await screen.findByRole('link', { name: /Trị mụn 10 buổi/ });
  expect(link.getAttribute('href')).toBe('/lieu-trinh/0199f000-0000-7000-8000-000000000c01');
  expect(screen.queryByRole('link', { name: /Facial/ })).toBeNull();
});

it('loads the next treatment history page with the cursor and hides the button at the end', async () => {
  const { historyQueries } = stub({
    treatment: (url) =>
      url.searchParams.get('cursor') === 'c1'
        ? json({
            items: [appointmentEntry({ name: 'Massage' })],
            nextCursor: null,
            totalSpentVnd: 9000000,
          })
        : json({
            items: [packageEntry()],
            nextCursor: 'c1',
            totalSpentVnd: 9000000,
          }),
  });
  view();
  const more = await screen.findByRole('button', { name: 'Tải thêm' });
  await userEvent.click(more);
  expect(await screen.findByText(/Massage/)).toBeTruthy();
  expect(screen.getByText(/Trị mụn 10 buổi/)).toBeTruthy();
  expect(historyQueries.some((q) => q.get('cursor') === 'c1')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
});

it('shows an alert with retry when treatment history fails while other tabs still render', async () => {
  stub({
    treatment: () => problem(500, 'INTERNAL'),
    orders: () =>
      json({
        items: [productOrder()],
        nextCursor: null,
        totalSpentVnd: 450000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
  });
  view(testClient());
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(await screen.findByText(/Serum 150\.000 ₫ × 3/)).toBeTruthy();
});

it('shows the network message when fetch throws', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL((input as Request).url);
      if (url.pathname.endsWith('/portal/me/treatment-history')) throw new TypeError('offline');
      if (url.pathname.endsWith('/portal/me')) return json(meOk);
      return json(homeBody(true));
    }),
  );
  view(testClient());
  expect(await screen.findByText(t('errors.network'))).toBeTruthy();
});

it('goes back to sign-in when treatment history answers 401', async () => {
  let meCalls = 0;
  stub({
    treatment: () => problem(401, 'PORTAL_SESSION_INVALID'),
    me: () => {
      meCalls += 1;
      return meCalls === 1 ? json(meOk) : problem(401, 'PORTAL_SESSION_INVALID');
    },
  });
  view(testClient());
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
  expect(meCalls).toBeGreaterThan(1);
});

it('refreshes the flag when treatment history answers 404 and shows not found once it is off', async () => {
  let homeCalls = 0;
  stub({
    treatment: () => problem(404, 'NOT_FOUND'),
    home: () => {
      homeCalls += 1;
      return json(homeBody(homeCalls === 1));
    },
  });
  view(testClient());
  expect(await screen.findByText('Không tìm thấy trang')).toBeTruthy();
  expect(homeCalls).toBeGreaterThan(1);
});

it('shows the unavailable notice when treatment history answers PORTAL_UNAVAILABLE', async () => {
  stub({ treatment: () => problem(404, 'PORTAL_UNAVAILABLE') });
  view(testClient());
  expect(await screen.findByText(t('unavailable.title'))).toBeTruthy();
});

it('drops treatment history, orders and payments data when the me cache is removed', async () => {
  stub({
    treatment: () =>
      json({
        items: [packageEntry()],
        nextCursor: null,
        totalSpentVnd: 9000000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
    orders: () =>
      json({
        items: [order()],
        nextCursor: null,
        totalSpentVnd: 9000000,
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      }),
    payments: () =>
      json({
        items: [payment({ orderItems: [{ kind: 'service', name: 'Facial', quantity: 1 }] })],
        nextCursor: null,
      }),
  });
  const client = testClient();
  view(client);
  await screen.findByText('9.000.000 ₫', { selector: 'dd' });
  await userEvent.click(screen.getByRole('button', { name: 'Lịch sử thu tiền' }));
  await screen.findByText('Tiền mặt');
  expect(client.getQueryData(TREATMENT_HISTORY_KEY)).toBeDefined();
  expect(client.getQueryData(PAYMENTS_KEY)).toBeDefined();
  await userEvent.click(screen.getByRole('button', { name: 'Lịch sử số dư' }));
  await screen.findByText('Chưa có lịch sử số dư.');
  expect(client.getQueryData(BALANCE_HISTORY_KEY)).toBeDefined();
  cleanup();
  client.removeQueries({ queryKey: ME_KEY });
  expect(client.getQueryData(TREATMENT_HISTORY_KEY)).toBeUndefined();
  expect(client.getQueryData([...ORDERS_KEY, 'treatment'])).toBeUndefined();
  expect(client.getQueryData(PAYMENTS_KEY)).toBeUndefined();
  expect(client.getQueryData(BALANCE_HISTORY_KEY)).toBeUndefined();
});

it('shows not found and never fetches me, history, orders or payments when the flag is off', async () => {
  const { urls } = stub({ phase2: false });
  view();
  expect(await screen.findByText('Không tìm thấy trang')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Trang chủ' }).getAttribute('href')).toBe('/');
  expect(hit(urls, '/portal/me')).toBe(false);
  expect(hit(urls, '/portal/me/treatment-history')).toBe(false);
  expect(hit(urls, '/portal/me/orders')).toBe(false);
  expect(hit(urls, '/portal/me/payments')).toBe(false);
  expect(hit(urls, '/portal/me/balance-history')).toBe(false);
});

it('shows no total and calls no endpoint while the flag is loading', () => {
  const { urls } = stub({ home: () => new Promise<Response>(() => {}) });
  view();
  expect(screen.queryByText('Tổng chi tiêu')).toBeNull();
  expect(hit(urls, '/portal/me/treatment-history')).toBe(false);
  expect(hit(urls, '/portal/me/orders')).toBe(false);
});

it('asks a guest to sign in and never fetches history, orders or payments', async () => {
  const { urls } = stub({ signedIn: false });
  view();
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đăng nhập' }).getAttribute('href')).toBe(
    '/dang-nhap?tiep-tuc=/don-hang',
  );
  expect(hit(urls, '/portal/me/treatment-history')).toBe(false);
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

const SPLIT_NOTE = 'Tiền trả dư 60.000 ₫ · Số dư được cấp 40.000 ₫';
const splitPage = (extra: Record<string, unknown> = {}) => ({
  items: [packageEntry()],
  nextCursor: null,
  totalSpentVnd: 1000000,
  creditAvailableVnd: 100000,
  cashCreditVnd: 60000,
  grantCreditVnd: 40000,
  ...extra,
});

it('shows the cash and grant split under the balance when a grant is present', async () => {
  stub({ treatment: () => json(splitPage()) });
  view();
  expect(await screen.findByText('100.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText(SPLIT_NOTE)).toBeTruthy();
});

it('shows no split note for a cash-only balance', async () => {
  const { container } = (() => {
    stub({
      treatment: () =>
        json({
          items: [packageEntry()],
          nextCursor: null,
          totalSpentVnd: 1000000,
          creditAvailableVnd: 250000,
          cashCreditVnd: 250000,
          grantCreditVnd: 0,
        }),
    });
    return view();
  })();
  expect(await screen.findByText('250.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(container.querySelector('.khach-summary-note')).toBeNull();
});

it('keeps the split note while the product tab loads', async () => {
  let resolveProduct!: (response: Response) => void;
  const productPromise = new Promise<Response>((resolve) => {
    resolveProduct = resolve;
  });
  stub({ treatment: () => json(splitPage()), orders: () => productPromise });
  view();
  expect(await screen.findByText(SPLIT_NOTE)).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sản phẩm' }));
  expect(screen.getByText(SPLIT_NOTE)).toBeTruthy();
  expect(screen.getByText('100.000 ₫', { selector: 'dd' })).toBeTruthy();
  resolveProduct(json({ ...splitPage(), items: [] }));
  expect(await screen.findByText('Chưa có đơn sản phẩm.')).toBeTruthy();
  expect(screen.getByText(SPLIT_NOTE)).toBeTruthy();
});

it('does not crash and shows no note when the first page lacks the split fields', async () => {
  const { container } = (() => {
    stub({
      treatment: () =>
        json({
          items: [packageEntry()],
          nextCursor: null,
          totalSpentVnd: 1000000,
          creditAvailableVnd: 250000,
        }),
    });
    return view();
  })();
  expect(await screen.findByText('250.000 ₫', { selector: 'dd' })).toBeTruthy();
  expect(container.querySelector('.khach-summary-note')).toBeNull();
});

it('does not render a grant list or reasons sent in extra fields', async () => {
  stub({
    treatment: () =>
      json(
        splitPage({
          grants: [{ id: 'grant-id-zz9', reason: 'secret-reason-zz9', expiresAt: '2027-01-01' }],
        }),
      ),
  });
  const { container } = view();
  expect(await screen.findByText(SPLIT_NOTE)).toBeTruthy();
  expect(container.textContent).not.toContain('grant-id-zz9');
  expect(container.textContent).not.toContain('secret-reason-zz9');
});

const balanceEntry = (n: number, over: Record<string, unknown> = {}) => ({
  id: `0199f000-0000-7000-8000-000000000f0${n}`,
  kind: 'grant',
  source: 'voucher',
  amountVnd: 100000,
  at: '2026-12-16T18:00:00.000000Z',
  branchName: 'Cơ sở 1',
  expiresOn: null,
  orderCancelled: false,
  ...over,
});
const openBalanceHistory = async () =>
  userEvent.click(await screen.findByRole('button', { name: 'Lịch sử số dư' }));
const BALANCE_PATH = '/portal/me/balance-history';

it('does not call balance history before its chip is pressed', async () => {
  const { urls } = stub();
  view();
  expect(await screen.findByText('Chưa có lịch sử liệu trình.')).toBeTruthy();
  expect(hit(urls, BALANCE_PATH)).toBe(false);
});

it('titles balance entries by kind and source, signs amounts and shows the grant expiry', async () => {
  const items = [
    balanceEntry(1, { amountVnd: 11000, expiresOn: '2027-01-31' }),
    balanceEntry(2, { source: 'session_conversion', amountVnd: 12000 }),
    balanceEntry(3, { source: 'service_return', amountVnd: 13000 }),
    balanceEntry(4, { source: 'product_return', amountVnd: 14000 }),
    balanceEntry(5, { source: 'adjustment', amountVnd: 15000 }),
    balanceEntry(6, { kind: 'spend', source: null, amountVnd: 16000, expiresOn: '2027-02-28' }),
    balanceEntry(7, { kind: 'expired', amountVnd: 17000 }),
    balanceEntry(8, { kind: 'voided', amountVnd: 18000 }),
  ];
  stub({ balanceHistory: () => json({ items, nextCursor: null }) });
  view();
  await openBalanceHistory();
  await screen.findByText('Mua voucher');
  for (const title of [
    'Mua voucher',
    'Quy đổi buổi',
    'Đổi trả dịch vụ',
    'Đổi trả sản phẩm',
    'Spa điều chỉnh',
    'Dùng số dư',
    'Số dư hết hạn',
    'Số dư bị hủy',
  ]) {
    expect(screen.getByText(title)).toBeTruthy();
  }
  for (const amount of [11000, 12000, 13000, 14000, 15000]) {
    expect(screen.getByText(formatVnd(amount)).className).toBe('khach-money');
  }
  for (const amount of [16000, 17000, 18000]) {
    expect(screen.getByText(formatVnd(-amount)).className).toContain('khach-money-neg');
  }
  expect(screen.getAllByText(/Hạn dùng/).map((el) => el.textContent)).toEqual([
    'Hạn dùng 31/01/2027',
  ]);
  expect(screen.getAllByText('17/12/2026 · Cơ sở 1')).toHaveLength(8);
  expect(screen.getByText('Tiền trả dư xem ở Lịch sử thu tiền.')).toBeTruthy();
});

it('marks a spend of a cancelled order without claiming a refund', async () => {
  stub({
    balanceHistory: () =>
      json({
        items: [balanceEntry(1, { kind: 'spend', amountVnd: 16000, orderCancelled: true })],
        nextCursor: null,
      }),
  });
  view();
  await openBalanceHistory();
  expect(await screen.findByText('Đơn đã hủy')).toBeTruthy();
  expect(screen.queryByText(/hoàn lại/i)).toBeNull();
  expect(screen.getByText(formatVnd(16000)).className).toBe('khach-money');
  expect(screen.queryByText(formatVnd(-16000))).toBeNull();
});

it('shows the empty balance history message without the cash note', async () => {
  stub();
  view();
  await openBalanceHistory();
  expect(await screen.findByText('Chưa có lịch sử số dư.')).toBeTruthy();
  expect(screen.queryByText('Tiền trả dư xem ở Lịch sử thu tiền.')).toBeNull();
});

it('loads the next balance history page with the cursor', async () => {
  const { balanceQueries } = stub({
    balanceHistory: (url) =>
      url.searchParams.get('cursor') === 'b1'
        ? json({ items: [balanceEntry(2, { amountVnd: 22000 })], nextCursor: null })
        : json({ items: [balanceEntry(1, { amountVnd: 21000 })], nextCursor: 'b1' }),
  });
  view();
  await openBalanceHistory();
  await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
  expect(await screen.findByText(formatVnd(22000))).toBeTruthy();
  expect(screen.getByText(formatVnd(21000))).toBeTruthy();
  expect(balanceQueries.map((q) => [q.get('limit'), q.get('cursor')])).toEqual([
    ['20', null],
    ['20', 'b1'],
  ]);
  expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
});

it('shows an error card for balance history and retries', async () => {
  const { balanceQueries } = stub({ balanceHistory: () => problem(500, 'INTERNAL') });
  view(testClient());
  await openBalanceHistory();
  expect(await screen.findByRole('alert')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await vi.waitFor(() => expect(balanceQueries).toHaveLength(2));
});

it('goes back to sign-in when balance history answers 401', async () => {
  let meCalls = 0;
  stub({
    balanceHistory: () => problem(401, 'PORTAL_SESSION_INVALID'),
    me: () => {
      meCalls += 1;
      return meCalls === 1 ? json(meOk) : problem(401, 'PORTAL_SESSION_INVALID');
    },
  });
  view(testClient());
  await openBalanceHistory();
  expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
});
