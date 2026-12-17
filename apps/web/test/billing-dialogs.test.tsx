// @vitest-environment jsdom
// S20-01c; invariants 2, 7: the order and payment dialogs against a scripted API.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import { parseVnd } from '../lib/billing/mutations';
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
const ORDER = uid(20);
const BRANCH = uid(2);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const WRITE = ['customer.view', 'customer.order', 'customer.payment'];
const order = (over: Record<string, unknown> = {}) => ({
  id: ORDER,
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 500_000,
  items: [],
  ...over,
});
const services = [
  { id: uid(31), name: 'Peel da', priceVnd: 300_000 },
  { id: uid(32), name: 'Tư vấn', priceVnd: null },
];

interface Options {
  permissions?: string[];
  orders?: unknown[];
  post?: () => Response | Promise<Response>;
  catalog?: () => Response;
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries((options.permissions ?? WRITE).map((p) => [p, ALL]));
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.post?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === '/services') return options.catalog?.() ?? json({ items: services });
    if (c.path === `/customers/${ID}/billing`)
      return json({ orderedVnd: 0, collectedVnd: 0, debtVnd: 700_000, creditVnd: 0 });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: options.orders ?? [order()], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`) return json({ items: [], nextCursor: null });
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const posts = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const submit = (name: string) => userEvent.click(dialog().getByRole('button', { name }));

async function openOrder() {
  await userEvent.click(await screen.findByRole('button', { name: 'Tạo đơn' }));
  await dialog().findByRole('option', { name: 'Peel da' });
}
/** The first "Thu tiền" is the debt card's, the second the order's. */
async function openPayment(index: 0 | 1) {
  await screen.findByText('Đã thu 0đ');
  const buttons = await screen.findAllByRole('button', { name: 'Thu tiền' });
  await userEvent.click(buttons[index]!);
}

describe('parseVnd', () => {
  it.each([
    ['18.500.000', 18_500_000],
    [' 18 500 000 ', 18_500_000],
    ['0', 0],
    ['1,000', null],
    ['1.5', null],
    ['-1', null],
    ['', null],
    ['9007199254740993', null],
  ])('%j -> %s', (text, expected) => expect(parseVnd(text)).toBe(expected));
});

describe('create order dialog', () => {
  it('sends one POST with the edited price', async () => {
    const calls = setup();
    await openOrder();
    expect(dialog().getByText('Khách: Chị Hà')).toBeTruthy();
    fill('Dịch vụ dòng 1', uid(31));
    expect(dialog().getByText('Tổng: 300.000đ')).toBeTruthy();
    fill('Giá dòng 1 (đ)', '250.000');
    await submit('Tạo đơn');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]!.path).toBe(`/customers/${ID}/orders`);
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      items: [{ kind: 'service', serviceId: uid(31), unitPriceVnd: 250_000 }],
    });
  });

  it('keeps between 1 and 20 rows', async () => {
    setup();
    await openOrder();
    expect(dialog().queryByRole('button', { name: /^Xóa dòng/ })).toBeNull();
    const add = dialog().getByRole('button', { name: 'Thêm dòng' });
    for (let i = 1; i < 20; i += 1) fireEvent.click(add);
    expect(dialog().queryByRole('button', { name: 'Thêm dòng' })).toBeNull();
    expect(dialog().getAllByRole('button', { name: /^Xóa dòng/ })).toHaveLength(20);
  });

  it.each([
    ['0', 1],
    ['', 0],
    ['1.5', 0],
  ])('price %j sends %i POST', async (price, count) => {
    const calls = setup();
    await openOrder();
    fill('Dịch vụ dòng 1', uid(32));
    expect((dialog().getByLabelText('Giá dòng 1 (đ)') as HTMLInputElement).value).toBe('');
    fill('Giá dòng 1 (đ)', price);
    await submit('Tạo đơn');
    if (count) await waitFor(() => expect(posts(calls)).toHaveLength(count));
    else {
      expect(dialog().getByRole('alert')).toBeTruthy();
      expect(posts(calls)).toHaveLength(0);
    }
  });

  it('GET /services 403: a notice and no submit', async () => {
    setup({ catalog: () => problem(403, 'FORBIDDEN') });
    await userEvent.click(await screen.findByRole('button', { name: 'Tạo đơn' }));
    expect(await dialog().findByText(/Không tải được danh mục dịch vụ/)).toBeTruthy();
    expect(dialog().getByRole('button', { name: 'Tạo đơn' })).toHaveProperty('disabled', true);
  });
});

describe('payment dialog', () => {
  it.each([
    [0, null, 700_000],
    [1, ORDER, 500_000],
  ] as const)('button %i pays with orderId %s', async (index, orderId, amountVnd) => {
    const calls = setup();
    await openPayment(index);
    await submit('Ghi thu');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd,
      method: 'cash',
      orderId,
    });
  });

  it('amount 0 sends nothing', async () => {
    const calls = setup();
    await openPayment(0);
    fill('Số tiền (đ)', '0');
    await submit('Ghi thu');
    expect(dialog().getByRole('alert')).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
  });

  it('two fast clicks send one POST', async () => {
    const calls = setup();
    await openPayment(0);
    const button = dialog().getByRole('button', { name: 'Ghi thu' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    [404, 'NOT_FOUND', /Không tìm thấy dữ liệu/],
    [409, 'PAYMENT_ALREADY_REVERSED', /đã được đảo/],
    [422, 'BRANCH_UNAVAILABLE', /Cơ sở này không dùng được/],
    [500, 'INTERNAL', /Chưa rõ đã lưu hay chưa/],
  ])('%i %s: message, dialog stays, billing refetched', async (status, code, message) => {
    const calls = setup({ post: () => problem(status, code) });
    await openPayment(0);
    const reads = () => calls.filter((c) => c.path === `/customers/${ID}/billing`).length;
    const before = reads();
    await submit('Ghi thu');
    expect(await dialog().findByText(message)).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

describe('while the POST is in flight', () => {
  it('Cancel, × and Escape keep the dialog open; it closes with a toast when saved', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ post: () => new Promise<Response>((r) => (resolve = r)) });
    await openPayment(0);
    await submit('Ghi thu');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    await submit('Hủy');
    await submit('Đóng');
    const element = screen.getByRole('dialog') as HTMLDialogElement;
    // Escape: `cancel` is refused; a close the browser forces anyway is undone.
    expect(fireEvent(element, new Event('cancel', { cancelable: true }))).toBe(false);
    act(() => element.close());
    expect(element.open).toBe(true);
    await submit('Ghi thu');
    expect(posts(calls)).toHaveLength(1);
    await act(async () => resolve(json({}, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Đã ghi thu')).toBeTruthy();
  });
});

describe('permissions', () => {
  it.each([
    [[], 0, 0],
    [['customer.payment'], 2, 0],
    [['customer.order'], 0, 1],
  ])('%j: %i pay, %i create buttons', async (extra, pay, create) => {
    setup({ permissions: ['customer.view', ...extra] });
    await screen.findByText('Đã thu 0đ');
    await waitFor(() => {
      expect(screen.queryAllByRole('button', { name: 'Thu tiền' })).toHaveLength(pay);
      expect(screen.queryAllByRole('button', { name: 'Tạo đơn' })).toHaveLength(create);
    });
  });

  it('a cancelled order has no pay button of its own', async () => {
    setup({ orders: [order({ status: 'cancelled' })] });
    await screen.findByText('Đã thu 0đ');
    // findByRole throws if there is more than the debt card's button.
    await userEvent.click(await screen.findByRole('button', { name: 'Thu tiền' }));
    expect(dialog().queryByRole('option', { name: /^Đơn #/ })).toBeNull();
  });
});
