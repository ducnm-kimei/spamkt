// @vitest-environment jsdom
// S20-03c; invariants 2, 8: sell a package with an order and a payment from the create dialog, the
// package line of the order dialog and the two cancel warnings, against a scripted API.
import { summarizeCustomerPackage } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import { PackagesTab } from '../components/packages/packages-tab';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(70);
const S1 = uid(31);
const ORDER = uid(20);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const FULL = ['customer.view', 'customer.package', 'customer.order', 'customer.payment'];
const plainOrder = {
  id: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  status: 'cancelled',
  cancelReason: 'Nhập nhầm',
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 100_000,
  items: [],
};
const services = [{ id: S1, name: 'Peel da', priceVnd: 300_000 }];

interface Options {
  permissions?: string[];
  packages?: unknown[];
  packagesFail?: boolean;
  orders?: unknown[];
  post?: () => Response | Promise<Response>;
}
function setup(tab: 'packages' | 'billing', options: Options = {}) {
  const permissions = Object.fromEntries((options.permissions ?? FULL).map((p) => [p, ALL]));
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.post?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === '/services') return json({ items: services });
    if (c.path === `/customers/${ID}/packages`)
      return options.packagesFail
        ? problem(500, 'INTERNAL')
        : json({ items: options.packages ?? [], nextCursor: null });
    if (c.path === `/customers/${ID}/billing`)
      return json({ orderedVnd: 0, collectedVnd: 0, debtVnd: 0, creditVnd: 0 });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: options.orders ?? [plainOrder], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`) return json({ items: [], nextCursor: null });
    return undefined;
  });
  renderScreen(
    tab === 'packages' ? (
      <PackagesTab customerId={ID} />
    ) : (
      <BillingTab customerId={ID} customerName="Chị Hà" />
    ),
  );
  return calls;
}
type Calls = ReturnType<typeof setup>;
const posts = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const input = (label: string) => dialog().getByLabelText(label) as HTMLInputElement;
const submit = () => userEvent.click(dialog().getByRole('button', { name: 'Tạo gói' }));

async function openCreate() {
  await userEvent.click((await screen.findAllByRole('button', { name: 'Tạo gói' }))[0]!);
  await dialog().findByRole('option', { name: 'Peel da' });
}
function fillValid(price = '18500000') {
  fill('Tiêu đề', 'Gói mới');
  fill('Dịch vụ dòng 1', S1);
  fill('Số buổi dòng 1', '4');
  fill('Giá tham khảo (đ)', price);
}
const PACKAGE_BODY = {
  title: 'Gói mới',
  branchId: null,
  expiresOn: null,
  referencePriceVnd: 18_500_000,
  internalNote: null,
  items: [{ serviceId: S1, sessionsIncluded: 4 }],
};

describe('package dialog: order and payment blocks', () => {
  it('without customer.order there is no block and Save calls /packages', async () => {
    const calls = setup('packages', { permissions: ['customer.view', 'customer.package'] });
    await openCreate();
    expect(dialog().queryByLabelText('Tạo đơn')).toBeNull();
    expect(dialog().queryByLabelText('Thu tiền ngay')).toBeNull();
    fillValid();
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe(`/customers/${ID}/packages`);
    expect(posts(calls)[0]!.body).toEqual(PACKAGE_BODY);
  });

  it('with customer.order but not customer.payment: order block only, no payment key', async () => {
    const calls = setup('packages', {
      permissions: ['customer.view', 'customer.package', 'customer.order'],
    });
    await openCreate();
    expect((dialog().getByLabelText('Tạo đơn') as HTMLInputElement).checked).toBe(true);
    expect(dialog().queryByLabelText('Thu tiền ngay')).toBeNull();
    fillValid();
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    const [call] = posts(calls);
    expect(call!.path).toBe(`/customers/${ID}/package-sales`);
    expect(call!.body).toEqual({
      package: PACKAGE_BODY,
      sale: { branchId: uid(2), unitPriceVnd: 18_500_000 },
    });
    expect('payment' in (call!.body as object)).toBe(false);
  });

  it('a 403 keeps the dialog and the entered data and shows the error', async () => {
    setup('packages', { post: () => problem(403, 'FORBIDDEN') });
    await openCreate();
    fillValid();
    await submit();
    expect(await dialog().findByText('Bạn không có quyền làm việc này.')).toBeTruthy();
    expect(input('Tiêu đề').value).toBe('Gói mới');
    expect(input('Giá bán (đ)').value).toBe('18500000');
  });

  it('prefills the price from the reference price; a manual edit survives later changes', async () => {
    setup('packages');
    await openCreate();
    fill('Giá tham khảo (đ)', '18500000');
    expect(input('Giá bán (đ)').value).toBe('18500000');
    fill('Giá bán (đ)', '17000000');
    fill('Giá tham khảo (đ)', '20000000');
    expect(input('Giá bán (đ)').value).toBe('17000000');
  });

  it('no reference price: Save is blocked until a price is typed; 0 is accepted', async () => {
    const calls = setup('packages');
    await openCreate();
    fillValid('');
    expect(input('Giá bán (đ)').value).toBe('');
    await submit();
    expect(await dialog().findByRole('alert')).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
    fill('Giá bán (đ)', '0');
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect((posts(calls)[0]!.body as { sale: unknown }).sale).toEqual({
      branchId: uid(2),
      unitPriceVnd: 0,
    });
  });

  it('payment on: amount defaults to the price, the body carries payment, amount 0 is blocked', async () => {
    const calls = setup('packages');
    await openCreate();
    fillValid();
    await userEvent.click(dialog().getByLabelText('Thu tiền ngay'));
    expect(input('Số tiền thu (đ)').value).toBe('18500000');
    fill('Số tiền thu (đ)', '0');
    await submit();
    expect(await dialog().findByRole('alert')).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
    fill('Số tiền thu (đ)', '5000000');
    fill('Phương thức', 'transfer');
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body).toEqual({
      package: PACKAGE_BODY,
      sale: { branchId: uid(2), unitPriceVnd: 18_500_000 },
      payment: { amountVnd: 5_000_000, method: 'transfer' },
    });
  });

  it('"Tạo đơn" off calls /packages with today\'s body only', async () => {
    const calls = setup('packages');
    await openCreate();
    fillValid();
    await userEvent.click(dialog().getByLabelText('Tạo đơn'));
    expect(dialog().queryByLabelText('Giá bán (đ)')).toBeNull();
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.path).toBe(`/customers/${ID}/packages`);
    expect(posts(calls)[0]!.body).toEqual(PACKAGE_BODY);
  });

  it('unchecking "Tạo đơn" hides the payment block and its fields', async () => {
    setup('packages');
    await openCreate();
    await userEvent.click(dialog().getByLabelText('Thu tiền ngay'));
    expect(dialog().getByLabelText('Số tiền thu (đ)')).toBeTruthy();
    await userEvent.click(dialog().getByLabelText('Tạo đơn'));
    expect(dialog().queryByLabelText('Thu tiền ngay')).toBeNull();
    expect(dialog().queryByLabelText('Số tiền thu (đ)')).toBeNull();
    expect(dialog().queryByLabelText('Phương thức')).toBeNull();
  });

  it('a manual payment amount is not overwritten by a later price change', async () => {
    setup('packages');
    await openCreate();
    fillValid();
    await userEvent.click(dialog().getByLabelText('Thu tiền ngay'));
    fill('Số tiền thu (đ)', '3000000');
    fill('Giá bán (đ)', '15000000');
    expect(input('Số tiền thu (đ)').value).toBe('3000000');
  });

  it('sends the chosen sale branch', async () => {
    const calls = setup('packages');
    await openCreate();
    fillValid();
    fill('Cơ sở bán', uid(3));
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect((posts(calls)[0]!.body as { sale: { branchId: string } }).sale.branchId).toBe(uid(3));
  });

  it('a double click on Save sends one request', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup('packages', { post: () => new Promise<Response>((r) => (resolve = r)) });
    await openCreate();
    fillValid();
    const button = dialog().getByRole('button', { name: 'Tạo gói' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    resolve(json({}, 201));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
  });

  it('a 422 BRANCH_UNAVAILABLE keeps the dialog open', async () => {
    setup('packages', { post: () => problem(422, 'BRANCH_UNAVAILABLE') });
    await openCreate();
    fillValid();
    await submit();
    expect(await dialog().findByText('Cơ sở này không dùng được.')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

const pkgRow = (over: Record<string, unknown> = {}) => ({
  id: uid(300),
  title: 'Gói 10 buổi',
  status: 'active',
  referencePriceVnd: 4_000_000,
  version: 1,
  items: [],
  ...over,
});

async function openOrder() {
  await userEvent.click(await screen.findByRole('button', { name: 'Tạo đơn' }));
  await dialog().findByRole('option', { name: 'Peel da' });
  await userEvent.click(dialog().getByRole('button', { name: 'Thêm dòng gói' }));
}

describe('order dialog: package line', () => {
  it('lists no package for a customer without packages', async () => {
    setup('billing');
    await openOrder();
    expect(dialog().getByLabelText('Gói của khách dòng 2')).toBeTruthy();
    expect(dialog().queryByRole('option', { name: 'Gói 10 buổi' })).toBeNull();
    expect(await dialog().findByText('Khách chưa có gói nào còn bán được.')).toBeTruthy();
  });

  it('shows an error, never "no packages", when the packages fail to load', async () => {
    setup('billing', { packagesFail: true });
    await openOrder();
    expect(await dialog().findByText('Không tải được gói của khách.')).toBeTruthy();
    expect(dialog().queryByText('Khách chưa có gói nào còn bán được.')).toBeNull();
  });

  it('does not list a cancelled package', async () => {
    setup('billing', { packages: [pkgRow({ status: 'cancelled' })] });
    await openOrder();
    expect(dialog().queryByRole('option', { name: 'Gói 10 buổi' })).toBeNull();
  });

  it('sends a package line with the reference price prefilled', async () => {
    const calls = setup('billing', { packages: [pkgRow()] });
    await openOrder();
    await dialog().findByRole('option', { name: 'Gói 10 buổi' });
    fill('Gói của khách dòng 2', uid(300));
    expect(input('Giá dòng 2 (đ)').value).toBe('4000000');
    fill('Dịch vụ dòng 1', S1);
    await userEvent.click(dialog().getByRole('button', { name: 'Tạo đơn' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect((posts(calls)[0]!.body as { items: unknown[] }).items).toEqual([
      { kind: 'service', serviceId: S1, unitPriceVnd: 300_000 },
      { kind: 'package', customerPackageId: uid(300), unitPriceVnd: 4_000_000 },
    ]);
  });
});

describe('cancel warnings', () => {
  const orderOf = (kind: 'service' | 'package') => ({
    id: ORDER,
    branchId: uid(2),
    branchName: 'Cơ sở Q1',
    status: 'active',
    cancelReason: null,
    createdAt: '2026-12-27T17:00:00.000Z',
    totalVnd: 500_000,
    items: [
      {
        id: uid(21),
        kind,
        serviceName: kind === 'service' ? 'Peel da' : null,
        packageTitle: kind === 'package' ? 'Gói 10 buổi' : null,
        customerPackageId: kind === 'package' ? uid(300) : null,
        unitPriceVnd: 500_000,
      },
    ],
  });

  it('cancelling an order with a package line says the package stays', async () => {
    setup('billing', { orders: [orderOf('package')] });
    expect(await screen.findByText('Gói 10 buổi')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy đơn' }));
    expect(dialog().getByText('Gói liệu trình không bị hủy theo đơn.')).toBeTruthy();
  });

  it('cancelling an order of services only has no such warning', async () => {
    setup('billing', { orders: [orderOf('service')] });
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy đơn' }));
    expect(dialog().getByLabelText('Lý do')).toBeTruthy();
    expect(screen.queryByText('Gói liệu trình không bị hủy theo đơn.')).toBeNull();
  });

  it('cancelling a package says the order and money are not refunded', async () => {
    setup('packages', {
      packages: [
        {
          ...pkgRow(),
          branchId: null,
          branchName: null,
          expiresOn: null,
          internalNote: null,
          cancelReason: null,
          createdBy: uid(1),
          createdByName: 'Lan',
          createdAt: '2026-12-01T03:00:00.000Z',
          ...summarizeCustomerPackage({
            status: 'active',
            expiresOn: null,
            vnToday: '2026-12-17',
            items: [],
          }),
        },
      ],
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy gói' }));
    expect(dialog().getByText('Đơn và tiền đã thu không tự hoàn.')).toBeTruthy();
  });
});
