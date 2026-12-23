// @vitest-environment jsdom
// S25-05g; invariants 2, 7: the retail sale screen (customer + items + cart + checkout + receipt)
// against a scripted API. No real service is reached; stock numbers are client-side hints.
import type { StockBalance } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SalePanel } from '../components/retail/sale-panel';
import type { Me } from '../lib/auth/use-me';
import { orderNo } from '../lib/billing/model';
import type { Product } from '../lib/inventory/products';
import type { Warehouse } from '../lib/inventory/warehouses';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(101);
const W1 = uid(111);
const P1 = uid(121);
const S1 = uid(131);
const CUSTOMER = uid(141);
const ORDER_ID = uid(20);
const V1 = uid(151);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const FULL = [
  'customer.view',
  'customer.edit',
  'customer.order',
  'customer.payment',
  'inventory.view',
  'inventory.manage',
];

const meWith = (permissions: readonly string[]) =>
  ({
    ...ownerMe,
    permissions: Object.fromEntries(permissions.map((name) => [name, ALL])),
  }) as unknown as Me;

const warehouse: Warehouse = {
  id: W1,
  name: 'Kho Q1',
  branchId: BRANCH,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const product: Product = {
  id: P1,
  code: 'SP01',
  name: 'Kem dưỡng',
  imageUrl: null,
  hasImage: false,
  baseUnit: 'Chai',
  kind: 'retail',
  status: 'active',
  category: null,
  archivedAt: null,
  salePriceVnd: 150_000,
  units: [],
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const balance = (quantity: string): StockBalance => ({
  warehouseId: W1,
  productId: P1,
  productCode: 'SP01',
  productName: 'Kem dưỡng',
  baseUnit: 'Chai',
  lotCode: 'L1',
  expiryDate: null,
  quantity,
  updatedAt: '2026-01-01T00:00:00Z',
});
const customerItem = {
  id: CUSTOMER,
  name: 'Nguyễn Lan',
  phone: '09xx xxx 123',
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-12-19T01:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [],
};
const order = (over: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 550_000,
  items: [
    {
      id: uid(51),
      kind: 'product',
      productId: P1,
      productName: 'Kem dưỡng',
      quantity: 2,
      unitPriceVnd: 150_000,
      serviceId: null,
      serviceName: null,
      customerPackageId: null,
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
    },
    {
      id: uid(52),
      kind: 'service',
      productId: null,
      productName: null,
      quantity: 1,
      unitPriceVnd: 250_000,
      serviceId: S1,
      serviceName: 'Peel da',
      customerPackageId: null,
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
    },
  ],
  ...over,
});

const voucherOption = (salePriceVnd = 800_000) => ({
  id: V1,
  name: 'Voucher 1 triệu',
  faceValueVnd: 1_000_000,
  salePriceVnd,
  validDays: 90,
});
const voucherOrder = () =>
  order({
    totalVnd: 800_000,
    items: [
      {
        id: uid(53),
        kind: 'voucher',
        productId: null,
        productName: null,
        quantity: 1,
        unitPriceVnd: 800_000,
        serviceId: null,
        serviceName: null,
        customerPackageId: null,
        packageTitle: null,
        voucherId: V1,
        voucherName: 'Voucher 1 triệu',
        faceValueVnd: 1_000_000,
        validDays: 90,
      },
    ],
  });

interface Routes {
  warehouses?: () => Response;
  balance?: string;
  order?: (n: number, call: Call) => Response;
  payment?: (n: number, call: Call) => Response;
  vouchers?: (n: number) => Response;
}

function setup(me: Me, routes: Routes = {}, onShowRecent?: () => void) {
  let orders = 0;
  let payments = 0;
  let voucherReads = 0;
  const calls = mockApi((call) => {
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/orders`) {
      orders += 1;
      return routes.order?.(orders, call) ?? json(order(), 201);
    }
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/payments`) {
      payments += 1;
      return routes.payment?.(payments, call) ?? json({ id: uid(60) }, 201);
    }
    if (call.path === '/inventory/warehouses') {
      return routes.warehouses?.() ?? json({ items: [warehouse], nextCursor: null });
    }
    if (call.path === '/inventory/products') return json({ items: [product], nextCursor: null });
    if (call.path === '/inventory/balances') {
      return json({ items: [balance(routes.balance ?? '5')], nextCursor: null });
    }
    if (call.path === '/services') {
      return json({ items: [{ id: S1, name: 'Peel da', priceVnd: 300_000 }] });
    }
    if (call.path === '/voucher-options') {
      voucherReads += 1;
      return routes.vouchers?.(voucherReads) ?? json({ items: [voucherOption()] });
    }
    if (call.path === '/customers') return json({ items: [customerItem], nextCursor: null });
    return problem(500, 'UNEXPECTED');
  });
  renderScreen(<SalePanel me={me} branchId={BRANCH} onShowRecent={onShowRecent} />);
  return calls;
}

const posts = (calls: Call[], suffix: string) =>
  calls.filter((call) => call.method === 'POST' && call.path.endsWith(suffix));
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

async function pickCustomer() {
  const input = await screen.findByRole('combobox', { name: 'Tìm khách' });
  fireEvent.change(input, { target: { value: 'an' } });
  await screen.findByText(/Nguyễn Lan/);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Tìm khách' })).toBeNull());
}

async function addProduct() {
  const input = await screen.findByRole('combobox', { name: 'Sản phẩm' });
  await screen.findByRole('option', { name: /Kem dưỡng/ });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByLabelText('Số lượng Kem dưỡng');
}

async function addService() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Dịch vụ' }));
  fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
  await screen.findByLabelText('Giá Peel da');
}

describe('SalePanel happy path', () => {
  it('creates the order then the payment, shows the receipt and starts the next sale', async () => {
    const calls = setup(meWith(FULL));
    await pickCustomer();
    await addProduct();
    await addService();
    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Giá Peel da'), { target: { value: '250000' } });

    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });

    const [orderCall] = posts(calls, '/orders');
    expect(posts(calls, '/orders')).toHaveLength(1);
    expect(orderCall!.path).toBe(`/customers/${CUSTOMER}/orders`);
    expect(orderCall!.body).toEqual({
      branchId: BRANCH,
      items: [
        { kind: 'product', productId: P1, quantity: 2, unitPriceVnd: 150_000 },
        { kind: 'service', serviceId: S1, unitPriceVnd: 250_000 },
      ],
    });
    expect('warehouseId' in orderCall!.body).toBe(false);
    expect(orderCall!.headers['idempotency-key']).toBeTruthy();
    const [payCall] = posts(calls, '/payments');
    expect(payCall!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 550_000,
      method: 'cash',
      orderId: ORDER_ID,
    });

    expect(screen.getByText(`Đơn ${orderNo(ORDER_ID)}`)).toBeTruthy();
    expect(screen.getByText(/Cơ sở Q1 · \d{2}\/\d{2}\/\d{4}/)).toBeTruthy();
    expect(screen.getByText(/Kem dưỡng/)).toBeTruthy();
    expect(screen.getByText(/Peel da/)).toBeTruthy();
    expect(screen.getByText(/Đã thu 550\.000đ/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Đã tạo đơn' }));

    fireEvent.click(button('Bán tiếp'));
    const next = await screen.findByRole('combobox', { name: 'Tìm khách' });
    await waitFor(() => expect(document.activeElement).toBe(next));
    expect(screen.getByText(/Chưa có món nào/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Sản phẩm' })).toBeTruthy();
    expect(screen.queryByText(/Nguyễn Lan/)).toBeNull();
  });

  it('creates an order without payment and offers the profile link to collect later', async () => {
    const calls = setup(meWith(FULL));
    await pickCustomer();
    await addProduct();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText('Chưa thu');
    expect(posts(calls, '/payments')).toHaveLength(0);
    const link = screen.getByRole('link', { name: 'Mở hồ sơ để thu tiền' });
    expect(link.getAttribute('href')).toBe(`/khach-hang/${CUSTOMER}`);
  });
});

describe('SalePanel permissions', () => {
  it('hides payment without customer.payment and never sends a payment', async () => {
    const calls = setup(meWith(FULL.filter((name) => name !== 'customer.payment')));
    await pickCustomer();
    await addProduct();
    expect(screen.queryByRole('button', { name: 'Tạo đơn + thu tiền' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText('Chưa thu');
    expect(posts(calls, '/payments')).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'Mở hồ sơ để thu tiền' })).toBeNull();
  });

  it('hides quick add without customer.edit', async () => {
    setup(meWith(FULL.filter((name) => name !== 'customer.edit')));
    await screen.findByRole('combobox', { name: 'Tìm khách' });
    expect(screen.queryByRole('button', { name: 'Thêm khách nhanh' })).toBeNull();
  });

  it('shows services only and a notice without an inventory permission', async () => {
    const calls = setup(meWith(['customer.view', 'customer.order']));
    await screen.findByText(/chưa có quyền xem kho/);
    expect(screen.queryByRole('tab', { name: 'Sản phẩm' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Dịch vụ' })).toBeTruthy();
    expect(calls.some((call) => call.path.startsWith('/inventory'))).toBe(false);
  });

  it('shows the inventory-off notice on 403 INVENTORY_DISABLED', async () => {
    setup(meWith(FULL), { warehouses: () => problem(403, 'INVENTORY_DISABLED') });
    await screen.findByText(/chưa bật kho/);
    expect(screen.queryByRole('tab', { name: 'Sản phẩm' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Dịch vụ' })).toBeTruthy();
  });

  it('maps an API 403 on the order to the forbidden message', async () => {
    setup(meWith(FULL), { order: () => problem(403, 'FORBIDDEN') });
    await pickCustomer();
    await addProduct();
    fireEvent.click(button('Tạo đơn'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Bạn không có quyền thao tác này.');
  });
});

describe('SalePanel validation and stock lock', () => {
  it('disables both buttons with the reason until customer, items and price are valid', async () => {
    setup(meWith(FULL));
    await screen.findByRole('combobox', { name: 'Tìm khách' });
    expect(button('Tạo đơn').disabled).toBe(true);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(true);
    expect(screen.getAllByText('Hãy chọn khách trước.').length).toBeGreaterThan(0);

    await pickCustomer();
    expect(screen.getAllByText('Giỏ hàng đang trống.').length).toBeGreaterThan(0);
    expect(button('Tạo đơn').disabled).toBe(true);

    await addProduct();
    expect(button('Tạo đơn').disabled).toBe(false);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(false);

    fireEvent.change(screen.getByLabelText('Giá Kem dưỡng'), { target: { value: 'abc' } });
    expect(screen.getAllByText('Có dòng chưa có giá hợp lệ.').length).toBeGreaterThan(0);
    expect(button('Tạo đơn').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Giá Kem dưỡng'), { target: { value: '120000' } });
    expect(button('Tạo đơn').disabled).toBe(false);
  });

  it('locks a row above stock with a transfer link, and fixing it re-enables', async () => {
    setup(meWith(FULL), { balance: '2' });
    await pickCustomer();
    await addProduct();
    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '3' } });
    await screen.findByText('Chỉ còn 2. Số lượng đang vượt tồn.');
    expect(screen.getAllByText('Có dòng vượt tồn kho.').length).toBeGreaterThan(0);
    expect(button('Tạo đơn').disabled).toBe(true);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Chuyển kho' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '2' } });
    expect(button('Tạo đơn').disabled).toBe(false);
    expect(screen.queryAllByText('Có dòng vượt tồn kho.')).toHaveLength(0);
  });
});

describe('SalePanel failures', () => {
  it('keeps the cart on a 422 shortage, marks the row and re-enables the buttons', async () => {
    const shortage = {
      type: 'about:blank',
      title: 'x',
      status: 422,
      code: 'ORDER_INSUFFICIENT_STOCK',
      instance: '/',
      requestId: 'r',
      details: {
        shortages: [{ productId: P1, requested: 2, available: '1', otherWarehouses: [] }],
      },
    };
    setup(meWith(FULL), {
      order: () =>
        new Response(JSON.stringify(shortage), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    await pickCustomer();
    await addProduct();
    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '2' } });
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText('Không đủ tồn kho cho một số dòng. Đơn chưa tạo.');
    expect(screen.queryByRole('heading', { name: 'Đã tạo đơn' })).toBeNull();
    expect(screen.getByLabelText('Số lượng Kem dưỡng')).toBeTruthy();
    await screen.findByText('Chỉ còn 1. Số lượng đang vượt tồn.');
    expect(button('Tạo đơn').disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '1' } });
    expect(button('Tạo đơn').disabled).toBe(false);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(false);
  });

  it('keeps the created order when the payment fails and retries only on demand', async () => {
    const calls = setup(meWith(FULL), {
      payment: (n) => (n === 1 ? problem(500, 'INTERNAL_ERROR') : json({ id: uid(60) }, 201)),
    });
    await pickCustomer();
    await addProduct();
    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByText(/chưa thu được tiền/);
    expect(posts(calls, '/orders')).toHaveLength(1);
    expect(posts(calls, '/payments')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts(calls, '/payments')).toHaveLength(1);

    // The outcome of the first payment is unknown: the retry waits for the confirmation.
    expect(screen.getByText(/Chưa rõ lần thu trước đã thành công chưa/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở hồ sơ để thu tiền' }).getAttribute('href')).toBe(
      `/khach-hang/${CUSTOMER}`,
    );
    expect(button('Thu tiền').disabled).toBe(true);
    fireEvent.click(button('Thu tiền'));
    expect(posts(calls, '/payments')).toHaveLength(1);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tôi đã kiểm tra và đơn chưa được thu' }));
    expect(button('Thu tiền').disabled).toBe(false);

    fireEvent.click(button('Thu tiền'));
    await screen.findByText(/Đã thu/);
    expect(posts(calls, '/orders')).toHaveLength(1);
    expect(posts(calls, '/payments')).toHaveLength(2);
    expect(posts(calls, '/payments')[1]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 550_000,
      method: 'cash',
      orderId: ORDER_ID,
    });
  });

  it('retries a known payment failure at once, without the confirmation checkbox', async () => {
    const calls = setup(meWith(FULL), {
      payment: (n) => (n === 1 ? problem(403, 'FORBIDDEN') : json({ id: uid(60) }, 201)),
    });
    await pickCustomer();
    await addProduct();
    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByText(/chưa thu được tiền/);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(button('Thu tiền').disabled).toBe(false);
    fireEvent.click(button('Thu tiền'));
    await screen.findByText(/Đã thu/);
    expect(posts(calls, '/payments')).toHaveLength(2);
  });

  it('on an unknown failure reuses the key for the same intent, rotates it after an edit and offers recent orders', async () => {
    const onShowRecent = vi.fn();
    const calls = setup(
      meWith(FULL),
      { order: () => problem(500, 'INTERNAL_ERROR') },
      onShowRecent,
    );
    await pickCustomer();
    await addProduct();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    fireEvent.click(screen.getByRole('button', { name: 'Xem đơn gần đây' }));
    expect(onShowRecent).toHaveBeenCalledTimes(1);

    fireEvent.click(button('Tạo đơn'));
    await waitFor(() => expect(posts(calls, '/orders')).toHaveLength(2));
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    const [first, second] = posts(calls, '/orders');
    expect(second!.headers['idempotency-key']).toBe(first!.headers['idempotency-key']);

    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), { target: { value: '2' } });
    fireEvent.click(button('Tạo đơn'));
    await waitFor(() => expect(posts(calls, '/orders')).toHaveLength(3));
    const third = posts(calls, '/orders')[2]!;
    expect(third.headers['idempotency-key']).not.toBe(first!.headers['idempotency-key']);
  });

  it('sends one POST for a double click', async () => {
    const calls = setup(meWith(FULL), {
      order: () => problem(500, 'INTERNAL_ERROR'),
    });
    await pickCustomer();
    await addProduct();
    const create = button('Tạo đơn');
    fireEvent.click(create);
    fireEvent.click(create);
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    expect(posts(calls, '/orders')).toHaveLength(1);
  });
});

describe('SalePanel accessibility and privacy', () => {
  it('announces additions, focuses the receipt heading and toggles the mobile cart', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addProduct();
    const live = screen
      .getAllByRole('status')
      .find((node) => node.textContent === 'Đã thêm Kem dưỡng');
    expect(live).toBeTruthy();

    const toggle = screen.getByRole('button', { name: 'Xem giỏ' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);

    fireEvent.click(button('Tạo đơn'));
    const heading = await screen.findByRole('heading', { name: 'Đã tạo đơn' });
    expect(document.activeElement).toBe(heading);
    expect(
      screen
        .getAllByRole('status')
        .some((node) => node.textContent === `Đã tạo đơn ${orderNo(ORDER_ID)}`),
    ).toBe(true);
  });

  it('keeps the mobile cart bar and sheet above the bottom navigation', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addProduct();
    const toggle = screen.getByRole('button', { name: 'Xem giỏ' });
    const bar = toggle.parentElement!;
    expect(bar.className.split(' ')).toContain('bottom-[var(--app-bottom-offset)]');
    expect(bar.className.split(' ')).not.toContain('bottom-0');
    fireEvent.click(toggle);
    const sheet = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(sheet.className.split(' ')).toContain('bottom-[var(--app-bottom-offset)]');
    expect(sheet.className.split(' ')).not.toContain('bottom-0');
  });

  it('never puts digits of a phone number in the page', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addProduct();
    expect(within(document.body).getByText(/09xx xxx 123/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d{9,}/);
  });
});

const PENDING = 'Số dư voucher chỉ được cộng khi đơn được trả đủ.';
const optionReads = (calls: Call[]) => calls.filter((call) => call.path === '/voucher-options');

async function addVoucherLine() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Voucher' }));
  fireEvent.click(await screen.findByRole('option', { name: /Voucher 1 triệu/ }));
  await screen.findByRole('button', { name: 'Xóa Voucher 1 triệu' });
}

describe('SalePanel vouchers', () => {
  it('has no voucher tab without customer.order', async () => {
    const calls = setup(meWith(FULL.filter((name) => name !== 'customer.order')));
    await screen.findByRole('tab', { name: 'Dịch vụ' });
    expect(screen.queryByRole('tab', { name: 'Voucher' })).toBeNull();
    expect(optionReads(calls)).toHaveLength(0);
  });

  it('loads the options only on the tab, then sells and collects', async () => {
    const calls = setup(meWith(FULL), { order: () => json(voucherOrder(), 201) });
    await pickCustomer();
    expect(optionReads(calls)).toHaveLength(0);
    await addVoucherLine();
    expect(optionReads(calls)).toHaveLength(1);
    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByText(/Đã thu 800\.000đ/);
    expect(posts(calls, '/orders')[0]!.body).toEqual({
      branchId: BRANCH,
      items: [{ kind: 'voucher', voucherId: V1, unitPriceVnd: 800_000 }],
    });
    expect(posts(calls, '/payments')[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 800_000,
      method: 'cash',
      orderId: ORDER_ID,
    });
    expect(screen.queryByText(PENDING)).toBeNull();
  });

  it('never pays without customer.payment and says the balance is pending', async () => {
    const calls = setup(meWith(FULL.filter((name) => name !== 'customer.payment')), {
      order: () => json(voucherOrder(), 201),
    });
    await pickCustomer();
    await addVoucherLine();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText(PENDING);
    expect(posts(calls, '/payments')).toHaveLength(0);
  });

  it('keeps the pending note after a failed payment and does not retry on its own', async () => {
    const calls = setup(meWith(FULL), {
      order: () => json(voucherOrder(), 201),
      payment: () => problem(500, 'INTERNAL_ERROR'),
    });
    await pickCustomer();
    await addVoucherLine();
    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByText(/chưa thu được tiền/);
    expect(screen.getByText(PENDING)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts(calls, '/payments')).toHaveLength(1);
  });

  it('blocks other items while the cart has a voucher, across tabs', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addVoucherLine();
    fireEvent.click(screen.getByRole('tab', { name: 'Dịch vụ' }));
    fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
    expect(screen.queryByLabelText('Giá Peel da')).toBeNull();
    expect(
      screen.getByText(
        'Giỏ đang có voucher. Hãy tạo đơn hoặc xóa voucher trước khi thêm món khác.',
      ),
    ).toBeTruthy();
  });

  it('blocks a voucher while the cart has another item', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addService();
    fireEvent.click(screen.getByRole('tab', { name: 'Voucher' }));
    fireEvent.click(await screen.findByRole('option', { name: /Voucher 1 triệu/ }));
    expect(screen.getByText('Hãy xóa các món trong giỏ trước khi chọn voucher.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xóa Voucher 1 triệu' })).toBeNull();
  });

  it('on a 409 price change keeps the error and updates the cart price', async () => {
    const calls = setup(meWith(FULL), {
      order: () => problem(409, 'ORDER_VOUCHER_PRICE_CHANGED'),
      vouchers: (n) => json({ items: [voucherOption(n === 1 ? 800_000 : 850_000)] }),
    });
    await pickCustomer();
    await addVoucherLine();
    fireEvent.click(button('Tạo đơn'));
    const message = /Giá voucher vừa thay đổi/;
    await screen.findByText(message);
    const cart = document.getElementById(
      screen.getByRole('button', { name: 'Xem giỏ' }).getAttribute('aria-controls')!,
    )!;
    await waitFor(() => expect(within(cart).getAllByText('850.000đ').length).toBeGreaterThan(0));
    expect(screen.getByText(message)).toBeTruthy();
    expect(optionReads(calls).length).toBeGreaterThan(1);
    expect(posts(calls, '/orders')).toHaveLength(1);
  });

  it('offers a retry when the options cannot be loaded', async () => {
    const calls = setup(meWith(FULL), {
      vouchers: (n) =>
        n === 1 ? problem(500, 'INTERNAL_ERROR') : json({ items: [voucherOption()] }),
    });
    fireEvent.click(await screen.findByRole('tab', { name: 'Voucher' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('option', { name: /Voucher 1 triệu/ });
    expect(optionReads(calls)).toHaveLength(2);
  });
});
