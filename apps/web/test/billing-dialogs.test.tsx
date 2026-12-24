// @vitest-environment jsdom
// S20-01c; invariants 2, 7: the order and payment dialogs against a scripted API.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import { parseVnd } from '../lib/billing/mutations';
import {
  type Call,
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
  payments?: unknown[];
  creditAvailableVnd?: number;
  cashCreditVnd?: number;
  grantCreditVnd?: number;
  grants?: unknown[];
  paymentsReply?: (c: Call) => Response | Promise<Response>;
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
      return json({
        orderedVnd: 0,
        collectedVnd: 0,
        debtVnd: 700_000,
        creditVnd: 0,
        creditAvailableVnd: options.creditAvailableVnd ?? 0,
        ...(options.grants
          ? {
              cashCreditVnd: options.cashCreditVnd ?? 0,
              grantCreditVnd: options.grantCreditVnd ?? 0,
              grantAppliedVnd: 0,
              grants: options.grants,
            }
          : {}),
      });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: options.orders ?? [order()], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`)
      return (
        options.paymentsReply?.(c) ?? json({ items: options.payments ?? [], nextCursor: null })
      );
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
  await screen.findByText('Đã thanh toán 0đ');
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

  it('422 ORDER_VOUCHER_MIXED: the Vietnamese message, the dialog stays open', async () => {
    const calls = setup({ post: () => problem(422, 'ORDER_VOUCHER_MIXED') });
    await openOrder();
    fill('Dịch vụ dòng 1', uid(31));
    await submit('Tạo đơn');
    expect(
      await dialog().findByText(
        'Voucher phải nằm ở đơn riêng, không gộp với dịch vụ, gói hay sản phẩm.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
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

  it('lists only active orders that still have a balance in the order selector', async () => {
    const OTHER = uid(21);
    setup({
      orders: [order(), order({ id: OTHER })],
      payments: [
        payment({ orderId: ORDER, amountVnd: 500_000 }),
        payment({ id: uid(42), orderId: OTHER, amountVnd: 200_000 }),
      ],
    });
    await screen.findByText('Đã thanh toán đủ');
    await waitFor(() => expect(buttons('Thu tiền')).toHaveLength(2));
    await userEvent.click(buttons('Thu tiền')[0]!);
    const select = dialog().getByLabelText('Gắn đơn') as HTMLSelectElement;
    expect(Array.from(select.options, (option) => option.value)).toEqual(['', OTHER]);
    expect(select.options[1]?.textContent).toContain('còn nợ 300.000đ');
  });

  it('shows an order balance in the option and caps credit by it', async () => {
    setup({
      orders: [order({ totalVnd: 9_000_000 })],
      payments: [payment({ amountVnd: 4_000_000 })],
      creditAvailableVnd: 5_550_000,
    });
    await screen.findByText('Thanh toán một phần');
    await userEvent.click(buttons('Thu tiền')[1]!);
    const select = dialog().getByLabelText('Gắn đơn') as HTMLSelectElement;
    expect(select.options[1]?.textContent).toContain('còn nợ 5.000.000đ');
    const checkbox = dialog().getByRole('checkbox', {
      name: /Dùng số dư khách \(có thể dùng 5\.550\.000đ\)/,
    });
    await userEvent.click(checkbox);
    expect((dialog().getByLabelText('Số tiền (đ)') as HTMLInputElement).value).toBe('5000000');
    expect(
      dialog().getByText('Trừ tối đa 5.000.000đ vào đơn này, không thu thêm tiền mặt.'),
    ).toBeTruthy();
  });

  it('waits for every payment page before enabling payment', async () => {
    let release: (response: Response) => void = () => {};
    const second = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = setup({
      paymentsReply: (c) =>
        c.search.includes('cursor=p2')
          ? second
          : json({ items: [payment({ amountVnd: 500_000 })], nextCursor: 'p2' }),
    });
    const initial = await screen.findAllByRole('button', { name: 'Thu tiền' });
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=p2'))).toBe(true));
    expect(initial).toHaveLength(2);
    expect(initial.every((button) => button.hasAttribute('disabled'))).toBe(true);
    release(json({ items: [], nextCursor: null }));
    expect(await screen.findByText('Đã thanh toán đủ')).toBeTruthy();
    await waitFor(() => expect(buttons('Thu tiền')).toHaveLength(1));
    expect(buttons('Thu tiền')[0]).toHaveProperty('disabled', false);
  });

  it('applies available credit to the selected order without collecting cash', async () => {
    const calls = setup({ creditAvailableVnd: 3_000_000 });
    await openPayment(1);
    const checkbox = dialog().getByRole('checkbox', { name: /Dùng số dư khách/ });
    expect(checkbox).toHaveProperty('disabled', false);
    await userEvent.click(checkbox);
    expect((dialog().getByLabelText('Số tiền (đ)') as HTMLInputElement).value).toBe('500000');
    expect(dialog().queryByLabelText('Phương thức')).toBeNull();
    await submit('Ghi thu');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 500_000,
      method: 'credit',
      orderId: ORDER,
    });
  });

  it('previews the grant and cash split, and still posts a plain credit body', async () => {
    const calls = setup({
      creditAvailableVnd: 6_000_000,
      cashCreditVnd: 2_000_000,
      grantCreditVnd: 4_000_000,
      grants: [
        {
          id: uid(81),
          amountVnd: 4_000_000,
          remainingVnd: 4_000_000,
          expiresOn: '2026-12-31',
          open: true,
          voucherName: null,
        },
      ],
      orders: [order({ totalVnd: 5_000_000 })],
    });
    await openPayment(1);
    await userEvent.click(dialog().getByRole('checkbox', { name: /Dùng số dư khách/ }));
    expect(dialog().getByText('Từ khoản cấp (hạn 31/12/2026): 4.000.000đ')).toBeTruthy();
    expect(dialog().getByText('Từ tiền khách trả dư: 1.000.000đ')).toBeTruthy();
    expect(
      dialog().getByText('Gồm 2.000.000đ tiền khách trả dư và 4.000.000đ số dư cấp.'),
    ).toBeTruthy();
    await submit('Ghi thu');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 5_000_000,
      method: 'credit',
      orderId: ORDER,
    });
  });

  it('shows no preview for an invalid amount', async () => {
    setup({
      creditAvailableVnd: 3_000_000,
      cashCreditVnd: 3_000_000,
      grants: [],
    });
    await openPayment(1);
    await userEvent.click(dialog().getByRole('checkbox', { name: /Dùng số dư khách/ }));
    expect(dialog().getByText('Từ tiền khách trả dư: 500.000đ')).toBeTruthy();
    fill('Số tiền (đ)', 'abc');
    expect(dialog().queryByText(/Từ tiền khách trả dư:/)).toBeNull();
  });

  it('a 422 CREDIT_INSUFFICIENT shows the error and refetches the billing summary', async () => {
    const calls = setup({
      creditAvailableVnd: 3_000_000,
      cashCreditVnd: 3_000_000,
      grants: [],
      post: () => problem(422, 'CREDIT_INSUFFICIENT'),
    });
    const billingCalls = () => calls.filter((c) => c.path === `/customers/${ID}/billing`).length;
    await openPayment(1);
    const before = billingCalls();
    await userEvent.click(dialog().getByRole('checkbox', { name: /Dùng số dư khách/ }));
    await submit('Ghi thu');
    expect(await dialog().findByText('Số dư khách không đủ để trừ.')).toBeTruthy();
    await waitFor(() => expect(billingCalls()).toBeGreaterThan(before));
  });

  it('requires an order before using credit and caps the amount by the order balance', async () => {
    const calls = setup({
      orders: [order()],
      creditAvailableVnd: 200_000,
    });
    await openPayment(0);
    const checkbox = dialog().getByRole('checkbox', { name: /Dùng số dư khách/ });
    expect(checkbox).toHaveProperty('disabled', true);
    fill('Gắn đơn', ORDER);
    expect(checkbox).toHaveProperty('disabled', false);
    await userEvent.click(checkbox);
    expect((dialog().getByLabelText('Số tiền (đ)') as HTMLInputElement).value).toBe('200000');
    await submit('Ghi thu');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toMatchObject({
      amountVnd: 200_000,
      method: 'credit',
      orderId: ORDER,
    });
  });

  it('unchecks credit when switching the order back to a general payment', async () => {
    const calls = setup({ creditAvailableVnd: 3_000_000 });
    await openPayment(1);
    const checkbox = dialog().getByRole('checkbox', { name: /Dùng số dư khách/ });
    await userEvent.click(checkbox);
    expect(checkbox).toHaveProperty('checked', true);
    fill('Gắn đơn', '');
    expect(checkbox).toHaveProperty('checked', false);
    expect(dialog().getByLabelText('Phương thức')).toBeTruthy();
    await submit('Ghi thu');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toMatchObject({
      amountVnd: 500_000,
      method: 'cash',
      orderId: null,
    });
  });

  const voucherOrder = () =>
    order({
      totalVnd: 5_000_000,
      items: [
        {
          id: uid(91),
          kind: 'voucher',
          serviceId: null,
          serviceName: null,
          customerPackageId: null,
          packageTitle: null,
          productId: null,
          productName: null,
          voucherId: uid(92),
          voucherName: 'Voucher 7tr',
          faceValueVnd: 7_000_000,
          validDays: null,
          unitPriceVnd: 5_000_000,
          quantity: 1,
        },
      ],
    });
  const openGrant = {
    id: uid(81),
    amountVnd: 10_000_000,
    remainingVnd: 10_000_000,
    expiresOn: null,
    open: true,
    voucherName: null,
  };

  it('a voucher order cannot take grant balance', async () => {
    setup({
      orders: [voucherOrder()],
      creditAvailableVnd: 10_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 10_000_000,
      grants: [openGrant],
    });
    await openPayment(1);
    expect(dialog().getByRole('checkbox', { name: /Dùng số dư khách/ })).toHaveProperty(
      'disabled',
      true,
    );
    expect(
      dialog().getByText('Đơn voucher chỉ trừ được tiền khách trả dư, không dùng số dư cấp.'),
    ).toBeTruthy();
  });

  it('a voucher order takes leftover cash only, also when picked in the dialog', async () => {
    const calls = setup({
      orders: [voucherOrder()],
      creditAvailableVnd: 12_000_000,
      cashCreditVnd: 2_000_000,
      grantCreditVnd: 10_000_000,
      grants: [openGrant],
    });
    await openPayment(0);
    fill('Gắn đơn', ORDER);
    await userEvent.click(dialog().getByRole('checkbox', { name: /Dùng số dư khách/ }));
    expect((dialog().getByLabelText('Số tiền (đ)') as HTMLInputElement).value).toBe('2000000');
    expect(dialog().getByText('Từ tiền khách trả dư: 2.000.000đ')).toBeTruthy();
    expect(dialog().queryByText(/Từ khoản cấp/)).toBeNull();
    await submit('Ghi thu');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 2_000_000,
      method: 'credit',
      orderId: ORDER,
    });
  });

  it('hides the credit option when no credit is available', async () => {
    setup();
    await openPayment(1);
    expect(dialog().queryByRole('checkbox', { name: /Dùng số dư khách/ })).toBeNull();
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
    [422, 'CREDIT_INSUFFICIENT', /Số dư khách không đủ/],
    [422, 'CREDIT_EXCEEDS_REMAINING', /vượt quá phần còn nợ/],
    [409, 'PAYMENT_CREDIT_IN_USE', /đã được dùng cho đơn khác/],
    [409, 'VOUCHER_VOIDED', /Voucher của đơn này đã bị hủy/],
    [409, 'VOUCHER_EXPIRED', /Voucher đã quá hạn/],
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
    await screen.findByText('Đã thanh toán 0đ');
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

const LINKED = uid(40);
const GENERAL = uid(41);
const payment = (over: Record<string, unknown> = {}) => ({
  id: LINKED,
  orderId: ORDER,
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  kind: 'payment',
  method: 'cash',
  amountVnd: 200_000,
  reversed: false,
  reason: null,
  actorName: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  ...over,
});
const both = [payment(), payment({ id: GENERAL, orderId: null, amountVnd: 100_000 })];
const buttons = (name: string) => screen.queryAllByRole('button', { name });

const CORRECT = 'Ghi khoản thu đúng';
const credit = (over: Record<string, unknown> = {}) =>
  payment({ id: uid(43), kind: 'credit', method: 'credit', amountVnd: 500_000, ...over });

describe('record the right payment on a fully paid order', () => {
  it.each([
    ['an overpaid order', { amountVnd: 5_000_000 }],
    ['an exactly paid order', { amountVnd: 500_000 }],
  ])('%s has the button; "Thu tiền" stays on the summary card only', async (_name, over) => {
    setup({ payments: [payment(over)] });
    expect(await screen.findByRole('button', { name: CORRECT })).toBeTruthy();
    expect(buttons('Thu tiền')).toHaveLength(1);
  });

  it.each([
    ['still in debt', {}, [payment()], 'Đã thanh toán 200.000đ', 2],
    ['paid by balance only', {}, [credit()], 'Đã thanh toán 500.000đ', 1],
    [
      'payment already reversed, then paid by balance',
      {},
      [
        payment({ amountVnd: 500_000, reversed: true }),
        payment({ id: uid(42), kind: 'reversal', amountVnd: 500_000, reason: 'Nhầm' }),
        credit(),
      ],
      'Đã thanh toán 500.000đ',
      1,
    ],
    ['cancelled', { status: 'cancelled' }, [payment({ amountVnd: 500_000 })], 'Đã thu 500.000đ', 1],
  ])('no button: %s', async (_name, over, payments, text, payButtons) => {
    setup({ orders: [order(over)], payments });
    await screen.findByText(text);
    // The pay buttons show that the permissions have loaded.
    await waitFor(() => expect(buttons('Thu tiền')).toHaveLength(payButtons));
    expect(buttons(CORRECT)).toHaveLength(0);
  });

  it('no button without customer.payment', async () => {
    setup({
      permissions: ['customer.view', 'customer.order'],
      payments: [payment({ amountVnd: 500_000 })],
    });
    await screen.findByText('Đã thanh toán 500.000đ');
    await waitFor(() => expect(buttons('Hủy đơn')).toHaveLength(1));
    expect(buttons(CORRECT)).toHaveLength(0);
  });

  it('no button while the payments are still loading', async () => {
    setup({ paymentsReply: () => new Promise<Response>(() => {}) });
    await waitFor(() => expect(buttons('Thu tiền')).toHaveLength(2));
    expect(screen.getByText('Đang tải khoản thu')).toBeTruthy();
    expect(buttons(CORRECT)).toHaveLength(0);
  });

  async function openCorrect(post?: Options['post']) {
    const calls = setup({
      payments: [payment({ amountVnd: 5_000_000 })],
      creditAvailableVnd: 4_500_000,
      post,
    });
    await userEvent.click(await screen.findByRole('button', { name: CORRECT }));
    return calls;
  }

  it('shows the hint, an empty amount, and neither the order nor the balance field', async () => {
    await openCorrect();
    expect(dialog().getByRole('heading', { name: CORRECT })).toBeTruthy();
    expect(dialog().getByText(/^Đơn này đã thu đủ\./)).toBeTruthy();
    expect(dialog().queryByLabelText('Gắn đơn')).toBeNull();
    expect(dialog().queryByRole('checkbox', { name: /Dùng số dư khách/ })).toBeNull();
    expect((dialog().getByLabelText('Số tiền (đ)') as HTMLInputElement).value).toBe('');
  });

  it.each(['', '0'])('amount %j sends nothing', async (amount) => {
    const calls = await openCorrect();
    fill('Số tiền (đ)', amount);
    await submit('Ghi thu');
    expect(dialog().getByRole('alert').textContent).toContain(
      'Nhập số tiền là số nguyên lớn hơn 0.',
    );
    expect(posts(calls)).toHaveLength(0);
  });

  it('sends one POST linked to the order, then says to reverse the wrong payment', async () => {
    const calls = await openCorrect();
    fill('Số tiền (đ)', '500.000');
    await submit('Ghi thu');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]!.path).toBe(`/customers/${ID}/payments`);
    expect(posts(calls)[0]!.body).toEqual({
      branchId: BRANCH,
      amountVnd: 500_000,
      method: 'cash',
      orderId: ORDER,
    });
    expect(await screen.findByText('Đã ghi khoản đúng. Đảo khoản sai để hoàn tất.')).toBeTruthy();
  });

  it('422 BRANCH_UNAVAILABLE: the message, the dialog stays open', async () => {
    const calls = await openCorrect(() => problem(422, 'BRANCH_UNAVAILABLE'));
    fill('Số tiền (đ)', '500.000');
    await submit('Ghi thu');
    expect(await dialog().findByText(/Cơ sở này không dùng được/)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
  });

  it('409 PAYMENT_NOT_REVERSIBLE on a reversal says to record the right payment first', async () => {
    setup({
      payments: [payment({ amountVnd: 500_000 })],
      post: () => problem(409, 'PAYMENT_NOT_REVERSIBLE'),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Đảo' }));
    fill('Lý do', 'Nhập nhầm');
    await submit('Xác nhận đảo');
    expect(await dialog().findByText(/Ghi khoản thu đúng trước/)).toBeTruthy();
  });
});

/** `index` picks among same-named buttons; the order's "Đảo" comes before the general one. */
async function openReason(name: 'Hủy đơn' | 'Đảo', index = 0) {
  await screen.findByText('Đã thanh toán 200.000đ');
  await waitFor(() => expect(buttons(name).length).toBeGreaterThan(index));
  await userEvent.click(buttons(name)[index]!);
}
async function openCancel() {
  const button = await screen.findByRole('button', { name: 'Hủy đơn' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  await userEvent.click(button);
}

const REASON_CASES = [
  [
    'Hủy đơn',
    0,
    `/customers/${ID}/orders/${ORDER}/cancel`,
    'Xác nhận hủy',
    'Đã hủy đơn và hoàn khoản đã thu',
    { reason: 'Nhập nhầm', reversePayments: true },
  ],
  [
    'Đảo',
    0,
    `/customers/${ID}/payments/${LINKED}/reverse`,
    'Xác nhận đảo',
    'Đã đảo khoản thu',
    { reason: 'Nhập nhầm' },
  ],
  [
    'Đảo',
    1,
    `/customers/${ID}/payments/${GENERAL}/reverse`,
    'Xác nhận đảo',
    'Đã đảo khoản thu',
    { reason: 'Nhập nhầm' },
  ],
] as const;

describe('cancel order and reverse payment', () => {
  it.each(['', '   '])('reason %j sends nothing and keeps the dialog', async (reason) => {
    const calls = setup({ payments: both });
    await openReason('Hủy đơn');
    fill('Lý do', reason);
    await submit('Xác nhận hủy');
    expect(dialog().getByRole('alert')).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
  });

  it.each(REASON_CASES)(
    '%s #%i: one POST with the trimmed reason, then a toast',
    async (name, index, path, confirm, saved, expectedBody) => {
      const calls = setup({ payments: both });
      await openReason(name, index);
      fill('Lý do', '  Nhập nhầm  ');
      const button = dialog().getByRole('button', { name: confirm });
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(posts(calls)).toHaveLength(1);
      expect(posts(calls)[0]!.path).toBe(path);
      expect(posts(calls)[0]!.body).toEqual(expectedBody);
      expect(await screen.findByText(saved)).toBeTruthy();
    },
  );

  it('shows the linked unreversed total checked by default and sends reversePayments true', async () => {
    const calls = setup({ payments: both });
    await openReason('Hủy đơn');
    const checkbox = dialog().getByRole('checkbox', { name: /Hoàn lại 200\.000đ/ });
    expect(checkbox).toHaveProperty('checked', true);
    expect(dialog().queryByText(/trả chung/)).toBeTruthy();
    fill('Lý do', 'Khách đổi ý');
    await submit('Xác nhận hủy');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toEqual({ reason: 'Khách đổi ý', reversePayments: true });
    expect(await screen.findByText('Đã hủy đơn và hoàn khoản đã thu')).toBeTruthy();
  });

  it('unchecking the refund sends only the reason and keeps the plain saved toast', async () => {
    const calls = setup({ payments: both });
    await openReason('Hủy đơn');
    await userEvent.click(dialog().getByRole('checkbox', { name: /Hoàn lại 200\.000đ/ }));
    fill('Lý do', 'Khách đổi ý');
    await submit('Xác nhận hủy');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toEqual({ reason: 'Khách đổi ý' });
    expect(await screen.findByText('Đã hủy đơn')).toBeTruthy();
  });

  it('offers no refund checkbox without unreversed linked payments (general only or already reversed)', async () => {
    setup({
      payments: [payment({ id: GENERAL, orderId: null, amountVnd: 100_000 })],
    });
    await openCancel();
    expect(dialog().queryByRole('checkbox')).toBeNull();
    expect(dialog().queryByText(/Hoàn lại/)).toBeNull();
  });

  it('offers no refund checkbox on already reversed linked payments', async () => {
    setup({
      payments: [
        payment({ reversed: true }),
        payment({ id: uid(42), kind: 'reversal', reversesPaymentId: LINKED, reason: 'Nhầm' }),
      ],
    });
    await openCancel();
    expect(dialog().queryByRole('checkbox')).toBeNull();
  });

  it('keeps cancel disabled until every payment page is loaded, then checks the refund by default', async () => {
    let release: (response: Response) => void = () => {};
    const second = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = setup({
      paymentsReply: (c) =>
        c.search.includes('cursor=p2') ? second : json({ items: [payment()], nextCursor: 'p2' }),
    });
    const cancel = await screen.findByRole('button', { name: 'Hủy đơn' });
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=p2'))).toBe(true));
    expect(cancel).toHaveProperty('disabled', true);
    release(
      json({
        items: [payment({ id: GENERAL, orderId: null, amountVnd: 100_000 })],
        nextCursor: null,
      }),
    );
    expect(await screen.findByText('Đã thanh toán 200.000đ')).toBeTruthy();
    expect(cancel).toHaveProperty('disabled', false);
    await userEvent.click(cancel);
    expect(dialog().getByRole('checkbox', { name: /Hoàn lại 200\.000đ/ })).toHaveProperty(
      'checked',
      true,
    );
  });

  it('without customer.payment: no refund checkbox, a warning, and cancel sends only the reason', async () => {
    const calls = setup({ permissions: ['customer.view', 'customer.order'], payments: both });
    await openReason('Hủy đơn');
    expect(dialog().queryByRole('checkbox')).toBeNull();
    expect(dialog().getByText(/không có quyền đảo khoản thu/)).toBeTruthy();
    fill('Lý do', 'Khách đổi ý');
    await submit('Xác nhận hủy');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)[0]!.body).toEqual({ reason: 'Khách đổi ý' });
    expect(await screen.findByText('Đã hủy đơn')).toBeTruthy();
  });

  it.each([
    ['Hủy đơn', 'Xác nhận hủy', 409, 'ORDER_NOT_EDITABLE', /không còn sửa được/],
    ['Đảo', 'Xác nhận đảo', 404, 'NOT_FOUND', /Không tìm thấy dữ liệu/],
    ['Đảo', 'Xác nhận đảo', 422, 'PAYMENT_NOT_REVERSIBLE', /không đảo được/],
    ['Hủy đơn', 'Xác nhận hủy', 409, 'VOUCHER_IN_USE', /voucher này đã được dùng/],
    ['Đảo', 'Xác nhận đảo', 409, 'VOUCHER_IN_USE', /voucher này đã được dùng/],
    ['Đảo', 'Xác nhận đảo', 500, 'INTERNAL', /Chưa rõ đã lưu hay chưa/],
  ] as const)(
    '%s (%s) %i %s: message, dialog stays, billing refetched',
    async (name, confirm, status, code, message) => {
      const calls = setup({ payments: both, post: () => problem(status, code) });
      await openReason(name);
      const reads = () => calls.filter((c) => c.path === `/customers/${ID}/billing`).length;
      const before = reads();
      fill('Lý do', 'Nhập nhầm');
      await submit(confirm);
      expect(await dialog().findByText(message)).toBeTruthy();
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
    },
  );

  it.each(REASON_CASES)(
    '%s #%i: cannot be closed or sent twice while in flight',
    async (name, index, _path, confirm) => {
      let resolve!: (response: Response) => void;
      const calls = setup({
        payments: both,
        post: () => new Promise<Response>((r) => (resolve = r)),
      });
      await openReason(name, index);
      fill('Lý do', 'Nhập nhầm');
      await submit(confirm);
      await waitFor(() => expect(posts(calls)).toHaveLength(1));
      await submit('Hủy');
      await submit('Đóng');
      const element = screen.getByRole('dialog') as HTMLDialogElement;
      expect(fireEvent(element, new Event('cancel', { cancelable: true }))).toBe(false);
      act(() => element.close());
      expect(element.open).toBe(true);
      await submit(confirm);
      expect(posts(calls)).toHaveLength(1);
      await act(async () => resolve(json({}, 201)));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it.each([
    [[], { 'Tạo đơn': 0, 'Thu tiền': 0, 'Hủy đơn': 0, Đảo: 0 }],
    [['customer.payment'], { 'Tạo đơn': 0, 'Thu tiền': 2, 'Hủy đơn': 0, Đảo: 2 }],
    [['customer.order'], { 'Tạo đơn': 1, 'Thu tiền': 0, 'Hủy đơn': 1, Đảo: 0 }],
  ])('view plus %j shows %j', async (extra, expected) => {
    setup({ permissions: ['customer.view', ...extra], payments: both });
    await screen.findByText('Đã thanh toán 200.000đ');
    await waitFor(() => {
      for (const [name, count] of Object.entries(expected))
        expect(buttons(name)).toHaveLength(count);
    });
  });

  it('no cancel on a cancelled order, no reverse on reversed or reversal rows', async () => {
    setup({
      orders: [order({ status: 'cancelled' })],
      payments: [
        payment({ reversed: true }),
        payment({ id: uid(42), kind: 'reversal', reason: 'Nhầm' }),
      ],
    });
    await screen.findByText('Đã thu 0đ');
    // Only the debt card's "Thu tiền" is left; it also shows the permissions have loaded.
    await waitFor(() => expect(buttons('Thu tiền')).toHaveLength(1));
    expect(buttons('Hủy đơn')).toHaveLength(0);
    expect(buttons('Đảo')).toHaveLength(0);
  });
});
