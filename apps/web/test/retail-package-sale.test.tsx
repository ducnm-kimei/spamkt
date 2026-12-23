// @vitest-environment jsdom
// S25-07c; invariants 2, 7: selling a catalogue package template from the "Bán lẻ" screen through
// the atomic package-sale endpoint, against a scripted API. No real service is reached.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SalePanel } from '../components/retail/sale-panel';
import type { Me } from '../lib/auth/use-me';
import { orderNo } from '../lib/billing/model';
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

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(101);
const S1 = uid(131);
const CUSTOMER = uid(141);
const ORDER_ID = uid(20);
const TEMPLATE = uid(151);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
// No inventory permission: the screen opens on the services tab and sells no products.
const FULL = [
  'customer.view',
  'customer.edit',
  'customer.order',
  'customer.payment',
  'customer.package',
];

const meWith = (permissions: readonly string[]) =>
  ({
    ...ownerMe,
    permissions: Object.fromEntries(permissions.map((name) => [name, ALL])),
  }) as unknown as Me;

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
const template = {
  id: TEMPLATE,
  name: 'Gói peel da',
  referencePriceVnd: 4_000_000,
  kind: 'sessions',
  validDays: null,
  items: [{ serviceId: S1, serviceName: 'Peel da', sessionsIncluded: 5 }],
};
const packageOrder = {
  id: ORDER_ID,
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 4_000_000,
  items: [
    {
      id: uid(51),
      kind: 'package',
      productId: null,
      productName: null,
      quantity: 1,
      unitPriceVnd: 4_000_000,
      serviceId: null,
      serviceName: null,
      customerPackageId: uid(300),
      packageTitle: 'Gói peel da',
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
    },
  ],
};

interface Routes {
  templates?: () => Response;
  sale?: (n: number, call: Call) => Response;
}

function setup(me: Me, routes: Routes = {}, onShowRecent?: () => void) {
  let sales = 0;
  const calls = mockApi((call) => {
    if (call.method === 'POST' && call.path === `/customers/${CUSTOMER}/package-sales`) {
      sales += 1;
      return (
        routes.sale?.(sales, call) ??
        json(
          {
            order: packageOrder,
            package: { id: uid(300) },
            payment: (call.body as { payment: unknown }).payment === null ? null : { id: uid(60) },
          },
          201,
        )
      );
    }
    if (call.path === '/customer-package-templates') {
      return routes.templates?.() ?? json({ items: [template] });
    }
    if (call.path === '/services') {
      return json({ items: [{ id: S1, name: 'Peel da', priceVnd: 300_000 }] });
    }
    if (call.path === '/customers') return json({ items: [customerItem], nextCursor: null });
    return problem(500, 'UNEXPECTED');
  });
  renderScreen(<SalePanel me={me} branchId={BRANCH} onShowRecent={onShowRecent} />);
  return calls;
}

const sales = (calls: Call[]) =>
  calls.filter((call) => call.method === 'POST' && call.path.endsWith('/package-sales'));
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

async function pickCustomer() {
  const input = await screen.findByRole('combobox', { name: 'Tìm khách' });
  fireEvent.change(input, { target: { value: 'an' } });
  await screen.findByText(/Nguyễn Lan/);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Tìm khách' })).toBeNull());
}

async function addPackage() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
  fireEvent.click(await screen.findByRole('option', { name: /Gói peel da/ }));
  await screen.findByLabelText('Giá Gói peel da');
}

async function addService() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Dịch vụ' }));
  fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
  await screen.findByLabelText('Giá Peel da');
}

const announced = (text: string) =>
  screen.getAllByRole('status').some((node) => node.textContent === text);

describe('SalePanel package tab permissions', () => {
  it('shows the tab with customer.package and customer.order', async () => {
    setup(meWith(FULL));
    expect(await screen.findByRole('tab', { name: 'Gói liệu trình' })).toBeTruthy();
  });

  it.each(['customer.package', 'customer.order'])('hides the tab without %s', async (name) => {
    setup(meWith(FULL.filter((permission) => permission !== name)));
    await screen.findByRole('tab', { name: 'Dịch vụ' });
    expect(screen.queryByRole('tab', { name: 'Gói liệu trình' })).toBeNull();
  });

  it('hides the payment button without customer.payment and sends payment null', async () => {
    const calls = setup(meWith(FULL.filter((name) => name !== 'customer.payment')));
    await pickCustomer();
    await addPackage();
    expect(screen.queryByRole('button', { name: 'Tạo đơn + thu tiền' })).toBeNull();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText('Chưa thu');
    expect(sales(calls)[0]!.body).toEqual({
      package: { catalogPackageId: TEMPLATE },
      sale: { branchId: BRANCH, unitPriceVnd: 4_000_000 },
      payment: null,
    });
  });
});

describe('SalePanel package sale flow', () => {
  it('needs a customer first', async () => {
    setup(meWith(FULL));
    await addPackage();
    expect(button('Tạo đơn').disabled).toBe(true);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(true);
    expect(screen.getAllByText('Hãy chọn khách trước.').length).toBeGreaterThan(0);
  });

  it('puts one prefilled line in the cart, then sells it unpaid in one POST', async () => {
    const calls = setup(meWith(FULL));
    await pickCustomer();
    await addPackage();
    expect((screen.getByLabelText('Giá Gói peel da') as HTMLInputElement).value).toBe('4000000');
    expect(screen.getAllByText('Peel da × 5').length).toBeGreaterThan(1);

    fireEvent.click(button('Tạo đơn'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });

    expect(sales(calls)).toHaveLength(1);
    const [sale] = sales(calls);
    expect(sale!.path).toBe(`/customers/${CUSTOMER}/package-sales`);
    expect(sale!.body).toEqual({
      package: { catalogPackageId: TEMPLATE },
      sale: { branchId: BRANCH, unitPriceVnd: 4_000_000 },
      payment: null,
    });
    expect(
      calls.filter((call) => call.method === 'POST' && /\/(orders|payments)$/.test(call.path)),
    ).toHaveLength(0);
    expect(screen.getByText(`Đơn ${orderNo(ORDER_ID)}`)).toBeTruthy();
    expect(screen.getByText('Gói peel da')).toBeTruthy();
    expect(screen.getByText('Chưa thu')).toBeTruthy();
  });

  it('sells and collects in the same request', async () => {
    const calls = setup(meWith(FULL));
    await pickCustomer();
    await addPackage();
    fireEvent.click(button('Tạo đơn + thu tiền'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });
    expect(sales(calls)).toHaveLength(1);
    expect(sales(calls)[0]!.body).toEqual({
      package: { catalogPackageId: TEMPLATE },
      sale: { branchId: BRANCH, unitPriceVnd: 4_000_000 },
      payment: { amountVnd: 4_000_000, method: 'cash' },
    });
    expect(screen.getByText(/Đã thu 4\.000\.000đ/)).toBeTruthy();
    expect(calls.some((call) => call.path.endsWith('/payments'))).toBe(false);
  });

  it('sends the edited price', async () => {
    const calls = setup(meWith(FULL));
    await pickCustomer();
    await addPackage();
    fireEvent.change(screen.getByLabelText('Giá Gói peel da'), { target: { value: '3500000' } });
    fireEvent.click(button('Tạo đơn'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });
    expect(sales(calls)[0]!.body).toMatchObject({ sale: { unitPriceVnd: 3_500_000 } });
  });

  it('disables both buttons while the price is empty', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addPackage();
    fireEvent.change(screen.getByLabelText('Giá Gói peel da'), { target: { value: '' } });
    expect(screen.getAllByText('Có dòng chưa có giá hợp lệ.').length).toBeGreaterThan(0);
    expect(button('Tạo đơn').disabled).toBe(true);
    expect(button('Tạo đơn + thu tiền').disabled).toBe(true);
  });

  it('sends one POST for a double click', async () => {
    const calls = setup(meWith(FULL), { sale: () => problem(500, 'INTERNAL_ERROR') });
    await pickCustomer();
    await addPackage();
    const create = button('Tạo đơn');
    fireEvent.click(create);
    fireEvent.click(create);
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    expect(sales(calls)).toHaveLength(1);
  });

  it('starts the next sale from the receipt', async () => {
    setup(meWith(FULL));
    await pickCustomer();
    await addPackage();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });
    fireEvent.click(button('Bán tiếp'));
    await screen.findByRole('combobox', { name: 'Tìm khách' });
    expect(screen.getByText(/Chưa có món nào/)).toBeTruthy();
  });
});

describe('SalePanel package exclusivity', () => {
  it('refuses a package while the cart has a service', async () => {
    setup(meWith(FULL));
    await addService();
    fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
    fireEvent.click(await screen.findByRole('option', { name: /Gói peel da/ }));
    await waitFor(() =>
      expect(announced('Hãy xóa các món trong giỏ trước khi chọn gói liệu trình.')).toBe(true),
    );
    expect(screen.queryByLabelText('Giá Gói peel da')).toBeNull();
    expect(screen.getByLabelText('Giá Peel da')).toBeTruthy();
  });

  it('refuses a service while the cart has a package', async () => {
    setup(meWith(FULL));
    await addPackage();
    fireEvent.click(await screen.findByRole('tab', { name: 'Dịch vụ' }));
    fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
    await waitFor(() =>
      expect(
        announced('Giỏ đang có gói liệu trình. Hãy tạo đơn hoặc xóa gói trước khi thêm món khác.'),
      ).toBe(true),
    );
    expect(screen.queryByLabelText('Giá Peel da')).toBeNull();
    expect(screen.getByLabelText('Giá Gói peel da')).toBeTruthy();
  });

  it('always shows the exclusivity notice on the tab', async () => {
    setup(meWith(FULL));
    fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
    expect(await screen.findByText(/không chung giỏ với sản phẩm hoặc dịch vụ lẻ/)).toBeTruthy();
  });
});

describe('SalePanel package templates and errors', () => {
  it('explains a plan without the package feature', async () => {
    setup(meWith(FULL), { templates: () => problem(403, 'PORTAL_DISABLED') });
    fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
    expect(
      await screen.findByText('Gói cước hiện tại chưa dùng được gói liệu trình.'),
    ).toBeTruthy();
  });

  it('shows an empty list message', async () => {
    setup(meWith(FULL), { templates: () => json({ items: [] }) });
    fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
    expect(await screen.findByText('Chưa có gói mẫu phù hợp.')).toBeTruthy();
  });

  it('keeps the cart after a 404', async () => {
    setup(meWith(FULL), { sale: () => problem(404, 'NOT_FOUND') });
    await pickCustomer();
    await addPackage();
    fireEvent.click(button('Tạo đơn'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tìm thấy khách hoặc dữ liệu.');
    expect(screen.getByLabelText('Giá Gói peel da')).toBeTruthy();
  });

  it('maps an unavailable service on a 422', async () => {
    setup(meWith(FULL), { sale: () => problem(422, 'PACKAGE_SERVICE_UNAVAILABLE') });
    await pickCustomer();
    await addPackage();
    fireEvent.click(button('Tạo đơn'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Có dịch vụ không còn được bán.');
  });

  it('offers the recent orders after a 500', async () => {
    const onShowRecent = vi.fn();
    setup(meWith(FULL), { sale: () => problem(500, 'INTERNAL_ERROR') }, onShowRecent);
    await pickCustomer();
    await addPackage();
    fireEvent.click(button('Tạo đơn'));
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    fireEvent.click(button('Xem đơn gần đây'));
    expect(onShowRecent).toHaveBeenCalledTimes(1);
  });
});
