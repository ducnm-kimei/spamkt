// @vitest-environment jsdom
// S20-01b; invariants 2, 7: the read-only "Đơn & thu" tab against a scripted API.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import {
  json,
  mockApi,
  managerMe,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(70);
const ORDER = uid(20);
const order = (over: Record<string, unknown> = {}) => ({
  id: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  version: 1,
  createdBy: uid(1),
  createdByName: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 500_000,
  items: [
    {
      id: uid(30),
      kind: 'service',
      serviceId: uid(31),
      serviceName: 'Peel da',
      customerPackageId: null,
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
      productId: null,
      productName: null,
      unitPriceVnd: 500_000,
      quantity: 1,
    },
  ],
  ...over,
});
const payment = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  orderId: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  amountVnd: 100_000,
  method: 'cash',
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: uid(1),
  actorName: 'Lan',
  createdAt: '2026-12-28T03:00:00.000Z',
  reversed: false,
  ...over,
});
const ALL_SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const page = (items: unknown[], nextCursor: string | null = null) => json({ items, nextCursor });

interface BillingFixture {
  orderedVnd?: number;
  collectedVnd?: number;
  debtVnd?: number;
  creditVnd?: number;
  creditAvailableVnd?: number;
  cashCreditVnd?: number;
  grantCreditVnd?: number;
  grantAppliedVnd?: number;
  grants?: unknown[];
}
interface Options {
  me?: unknown;
  billing?: BillingFixture;
  summary?: () => Response;
  orders?: (c: Call) => Response;
  payments?: (c: Call) => Response | Promise<Response>;
}
function setup(options: Options = {}) {
  const calls = mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? ownerMe);
    if (c.path === `/customers/${ID}/billing`)
      return (
        options.summary?.() ??
        json({
          orderedVnd: 0,
          collectedVnd: 0,
          debtVnd: 0,
          creditVnd: 0,
          creditAvailableVnd: 0,
          ...options.billing,
        })
      );
    if (c.path === `/customers/${ID}/orders`) return options.orders?.(c) ?? page([]);
    if (c.path === `/customers/${ID}/payments`) return options.payments?.(c) ?? page([]);
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
  return calls;
}
const text = () => document.body.textContent ?? '';
const orderCards = () => screen.findAllByRole('group', { name: /^Đơn #/ });

describe('billing tab', () => {
  it('shows customer credit, never a negative debt', async () => {
    setup({
      billing: {
        collectedVnd: 50_000,
        debtVnd: -50_000,
        creditVnd: 50_000,
        creditAvailableVnd: 50_000,
      },
    });
    expect(await screen.findByText('Số dư khách: 50.000đ')).toBeTruthy();
    expect(within(screen.getByLabelText('Tổng cộng của khách')).getByText('Còn nợ')).toBeTruthy();
    expect(text()).not.toContain('-50.000');
  });

  it('no orders, no payments: empty state and a zero debt', async () => {
    setup();
    expect(await screen.findByText('Chưa có đơn nào')).toBeTruthy();
    const totals = within(screen.getByLabelText('Tổng cộng của khách'));
    expect(totals.queryByText('Tổng đơn hiệu lực')).toBeNull();
    expect(totals.getByText('Đã thanh toán')).toBeTruthy();
    expect(totals.getByText('Còn nợ')).toBeTruthy();
    expect(totals.getAllByText('0đ')).toHaveLength(2);
  });

  it('shows paid and remaining customer totals and the state and amounts of each order', async () => {
    const OTHER = uid(21);
    setup({
      billing: { orderedVnd: 1_000_000, collectedVnd: 200_000, debtVnd: 800_000, creditVnd: 0 },
      orders: () => page([order(), order({ id: OTHER })]),
      payments: () =>
        page([
          payment(40, { amountVnd: 100_000 }),
          payment(41, { id: uid(41), orderId: OTHER, amountVnd: 100_000 }),
        ]),
    });
    const totals = within(await screen.findByLabelText('Tổng cộng của khách'));
    expect(totals.queryByText('Tổng đơn hiệu lực')).toBeNull();
    expect(totals.queryByText('1.000.000đ')).toBeNull();
    expect(totals.getByText('Đã thanh toán')).toBeTruthy();
    expect(totals.getByText('200.000đ')).toBeTruthy();
    expect(totals.getByText('Còn nợ')).toBeTruthy();
    expect(totals.getByText('800.000đ')).toBeTruthy();
    const cards = await orderCards();
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(within(card).getByText('Thanh toán một phần')).toBeTruthy();
      expect(within(card).getByText('Đã thanh toán 100.000đ')).toBeTruthy();
      expect(within(card).getByText('Còn nợ 400.000đ')).toBeTruthy();
      expect(within(card).queryByText(/^Tổng:/)).toBeNull();
    }
  });

  it('shows an unpaid order as not paid with the full amount remaining', async () => {
    setup({ orders: () => page([order()]) });
    const [card] = await orderCards();
    expect(within(card!).getByText('Chưa thanh toán')).toBeTruthy();
    expect(within(card!).getByText('Đã thanh toán 0đ')).toBeTruthy();
    expect(within(card!).getByText('Còn nợ 500.000đ')).toBeTruthy();
  });

  it('keeps order balances and available credit apart from the net overpayment', async () => {
    setup({
      billing: {
        orderedVnd: 12_950_000,
        collectedVnd: 13_500_000,
        debtVnd: -550_000,
        creditVnd: 550_000,
        creditAvailableVnd: 5_550_000,
      },
      orders: () => page([order({ totalVnd: 9_000_000 })]),
      payments: () => page([payment(40, { amountVnd: 4_000_000 })]),
    });
    const totals = within(await screen.findByLabelText('Tổng cộng của khách'));
    expect(totals.queryByText('Tổng đơn hiệu lực')).toBeNull();
    expect(totals.queryByText('12.950.000đ')).toBeNull();
    expect(totals.getByText('7.950.000đ')).toBeTruthy();
    expect(totals.getByText('5.000.000đ')).toBeTruthy();
    expect(screen.getByText('Số dư khách: 5.550.000đ')).toBeTruthy();
    expect(screen.getByText('Khách dư sau khi trừ hết công nợ: 550.000đ')).toBeTruthy();
    const [card] = await orderCards();
    expect(within(card!).getByText('Đã thanh toán 4.000.000đ')).toBeTruthy();
    expect(within(card!).getByText('Còn nợ 5.000.000đ')).toBeTruthy();
  });

  it('shows net debt after using available credit', async () => {
    setup({
      billing: {
        orderedVnd: 500_000,
        collectedVnd: 300_000,
        debtVnd: 200_000,
        creditVnd: 0,
        creditAvailableVnd: 100_000,
      },
    });
    const totals = within(await screen.findByLabelText('Tổng cộng của khách'));
    expect(totals.getByText('200.000đ')).toBeTruthy();
    expect(totals.getByText('300.000đ')).toBeTruthy();
    expect(screen.getByText('Số dư khách: 100.000đ')).toBeTruthy();
    expect(screen.getByText('Sau khi dùng hết số dư, còn phải thu: 200.000đ')).toBeTruthy();
  });

  it('shows an overpaid order as paid with the excess amount', async () => {
    setup({
      orders: () => page([order()]),
      payments: () => page([payment(40, { amountVnd: 600_000 })]),
    });
    const [card] = await orderCards();
    expect(within(card!).getByText('Đã thanh toán đủ')).toBeTruthy();
    expect(within(card!).getByText('Đã thanh toán 600.000đ')).toBeTruthy();
    expect(within(card!).getByText('Thu thừa 100.000đ')).toBeTruthy();
  });

  it('shows an applied credit row and marks the order paid in full', async () => {
    setup({
      orders: () => page([order()]),
      payments: () => page([payment(40, { kind: 'credit', method: 'credit', amountVnd: 500_000 })]),
    });
    const [card] = await orderCards();
    expect(within(card!).getByText('Đã thanh toán đủ')).toBeTruthy();
    expect(within(card!).getByText('Đã thanh toán 500.000đ')).toBeTruthy();
    expect(within(card!).getByText('Còn nợ 0đ')).toBeTruthy();
    expect(screen.getByText('Trừ số dư')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Thu tiền' })).toHaveLength(0);
  });

  it('a cancelled order keeps its reason and history, without a remaining amount', async () => {
    setup({
      orders: () => page([order({ status: 'cancelled', cancelReason: 'Khách đổi ý' })]),
      payments: () => page([payment(40)]),
    });
    const [card] = await orderCards();
    expect(within(card!).getByText('Đã thu 100.000đ')).toBeTruthy();
    expect(within(card!).getByText('Đã hủy')).toBeTruthy();
    expect(within(card!).getByText('Lý do hủy: Khách đổi ý')).toBeTruthy();
    expect(within(card!).getByText('Tiền mặt')).toBeTruthy();
    expect(within(card!).queryByText(/Còn nợ/)).toBeNull();
  });

  it('a payment and its reversal net to zero and are both labelled', async () => {
    setup({
      orders: () => page([order()]),
      payments: () =>
        page([
          payment(41, { kind: 'reversal', reversesPaymentId: uid(40), reason: 'Ghi nhầm' }),
          payment(40, { reversed: true }),
        ]),
    });
    const [card] = await orderCards();
    expect(within(card!).getByText('Chưa thanh toán')).toBeTruthy();
    expect(within(card!).getByText('Đã thanh toán 0đ')).toBeTruthy();
    expect(within(card!).getByText('Còn nợ 500.000đ')).toBeTruthy();
    expect(screen.getByText('Đã đảo')).toBeTruthy();
    expect(screen.getByText('Đảo thu')).toBeTruthy();
    expect(screen.getByText('Lý do: Ghi nhầm')).toBeTruthy();
  });

  it('reads every payment page before showing any per-order sum', async () => {
    let release: (response: Response) => void = () => {};
    const second = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = setup({
      orders: () => page([order()]),
      payments: (c) => (c.search.includes('cursor=p2') ? second : page([payment(40)], 'p2')),
    });
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=p2'))).toBe(true));
    await screen.findByLabelText('Tổng cộng của khách');
    expect(text()).not.toContain('Đã thanh toán 100.000đ');
    release(page([payment(41)]));
    expect(await screen.findByText('Đã thanh toán 200.000đ')).toBeTruthy();
    expect(screen.getByText('(1 đơn chưa thu hết)')).toBeTruthy();
  });

  it('a general payment hides the unpaid count and is listed', async () => {
    setup({
      orders: () => page([order()]),
      payments: () => page([payment(40, { orderId: null })]),
    });
    expect(await screen.findByText('Thu trả chung')).toBeTruthy();
    expect(text()).not.toContain('đơn chưa thu hết');
  });

  it('more orders: no unpaid count, and "Xem thêm đơn" sends the cursor', async () => {
    const calls = setup({
      orders: (c) => (c.search.includes('cursor=o2') ? page([]) : page([order()], 'o2')),
    });
    await screen.findByText('Còn nợ 500.000đ');
    expect(text()).not.toContain('đơn chưa thu hết');
    await userEvent.click(screen.getByRole('button', { name: 'Xem thêm đơn' }));
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=o2'))).toBe(true));
  });

  it.each([
    ['billing 403', { summary: () => problem(403, 'FORBIDDEN') }],
    ['orders 404', { orders: () => problem(404, 'NOT_FOUND') }],
    ['payments 500', { payments: () => problem(500, 'INTERNAL') }],
  ] satisfies [string, Options][])('%s: a notice and no amount at all', async (_name, options) => {
    setup({ orders: () => page([order()]), ...options });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(text()).not.toMatch(/\dđ/);
  });

  describe('balance card', () => {
    const OPEN_GRANT = {
      id: uid(81),
      amountVnd: 10_000_000,
      remainingVnd: 7_000_000,
      expiresOn: '2026-12-31',
      open: true,
      voucherName: null,
    };
    const CLOSED_GRANT = {
      id: uid(82),
      amountVnd: 500_000,
      remainingVnd: 0,
      expiresOn: null,
      open: false,
      voucherName: null,
    };
    const withGrants = {
      orderedVnd: 10_000_000,
      collectedVnd: 7_000_000,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 7_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 7_000_000,
      grantAppliedVnd: 3_000_000,
      grants: [OPEN_GRANT, CLOSED_GRANT],
    };

    it('shows the total, then both sources and every grant when expanded', async () => {
      setup({ billing: withGrants });
      expect(await screen.findByText('Số dư khách: 7.000.000đ')).toBeTruthy();
      const toggle = screen.getByRole('button', { name: 'Chi tiết số dư' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      await userEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      const region = within(document.getElementById(toggle.getAttribute('aria-controls')!)!);
      expect(region.getByText('Tiền khách trả dư')).toBeTruthy();
      expect(region.getByText('Số dư cấp')).toBeTruthy();
      expect(region.getAllByText('Khoản cấp')).toHaveLength(2);
      expect(region.getByText('Còn 7.000.000đ / 10.000.000đ')).toBeTruthy();
      expect(region.getByText('Hạn 31/12/2026')).toBeTruthy();
      expect(region.getByText('Còn 0đ / 500.000đ')).toBeTruthy();
      expect(region.getByText('Không hạn')).toBeTruthy();
      expect(region.getByText('Đã đóng hoặc hết hạn')).toBeTruthy();
      expect(region.queryByText('Đã dùng hết')).toBeNull();
      expect(text()).not.toMatch(/lý do|reason/i);
    });

    it('titles a voucher grant with the voucher name', async () => {
      setup({
        billing: {
          ...withGrants,
          grants: [{ ...OPEN_GRANT, voucherName: 'Voucher 7 triệu' }, CLOSED_GRANT],
        },
      });
      await userEvent.click(await screen.findByRole('button', { name: 'Chi tiết số dư' }));
      expect(screen.getByText('Voucher 7 triệu')).toBeTruthy();
      expect(screen.getAllByText('Khoản cấp')).toHaveLength(1);
    });

    it('labels an open grant with nothing left as used up', async () => {
      setup({
        billing: {
          ...withGrants,
          grants: [{ ...OPEN_GRANT, remainingVnd: 0 }],
        },
      });
      await userEvent.click(await screen.findByRole('button', { name: 'Chi tiết số dư' }));
      expect(screen.getByText('Đã dùng hết')).toBeTruthy();
    });

    it('grants only: no "still owed after using the balance" line', async () => {
      setup({
        billing: {
          orderedVnd: 500_000,
          collectedVnd: 0,
          debtVnd: 200_000,
          creditVnd: 0,
          creditAvailableVnd: 300_000,
          cashCreditVnd: 0,
          grantCreditVnd: 300_000,
          grantAppliedVnd: 0,
          grants: [OPEN_GRANT],
        },
        orders: () => page([order()]),
      });
      expect(await screen.findByText('Số dư khách: 300.000đ')).toBeTruthy();
      expect(text()).not.toContain('còn phải thu');
      expect(text()).not.toContain('Khách dư sau khi trừ hết công nợ');
    });

    it('is absent without any balance or grant', async () => {
      setup();
      await screen.findByText('Chưa có đơn nào');
      expect(screen.queryByRole('button', { name: 'Chi tiết số dư' })).toBeNull();
      expect(text()).not.toContain('Số dư khách');
    });

    it('is shown without customer.payment, but with no pay button', async () => {
      setup({
        me: { ...managerMe, permissions: { 'customer.view': ALL_SCOPE } },
        billing: withGrants,
        orders: () => page([order()]),
      });
      expect(await screen.findByText('Số dư khách: 7.000.000đ')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Thu tiền' })).toBeNull();
    });
  });
});
