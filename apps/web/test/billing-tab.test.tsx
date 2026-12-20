// @vitest-environment jsdom
// S20-01b; invariants 2, 7: the read-only "Đơn & thu" tab against a scripted API.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import {
  json,
  mockApi,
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
const page = (items: unknown[], nextCursor: string | null = null) => json({ items, nextCursor });

interface Options {
  debt?: { debtVnd: number; creditVnd: number };
  summary?: () => Response;
  orders?: (c: Call) => Response;
  payments?: (c: Call) => Response | Promise<Response>;
}
function setup(options: Options = {}) {
  const calls = mockApi((c) => {
    if (c.path === '/me') return json(ownerMe);
    if (c.path === `/customers/${ID}/billing`)
      return (
        options.summary?.() ??
        json({ orderedVnd: 0, collectedVnd: 0, ...(options.debt ?? { debtVnd: 0, creditVnd: 0 }) })
      );
    if (c.path === `/customers/${ID}/orders`) return options.orders?.(c) ?? page([]);
    if (c.path === `/customers/${ID}/payments`) return options.payments?.(c) ?? page([]);
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
  return calls;
}
const text = () => document.body.textContent ?? '';

describe('billing tab', () => {
  it('shows customer credit, never a negative debt', async () => {
    setup({ debt: { debtVnd: -50_000, creditVnd: 50_000 } });
    expect(await screen.findByText('Khách dư 50.000đ')).toBeTruthy();
    expect(text()).not.toContain('-50.000');
  });

  it('no orders, no payments: empty state and a zero debt', async () => {
    setup();
    expect(await screen.findByText('Chưa có đơn nào')).toBeTruthy();
    expect(screen.getByText('Công nợ hiện tại: 0đ')).toBeTruthy();
  });

  it('shows an applied credit row and marks the order paid in full', async () => {
    setup({
      orders: () => page([order()]),
      payments: () => page([payment(40, { kind: 'credit', method: 'credit', amountVnd: 500_000 })]),
    });
    expect(await screen.findByText('Đã thu đủ')).toBeTruthy();
    expect(screen.getByText('Trừ số dư')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Thu tiền' })).toHaveLength(0);
  });

  it('a cancelled order keeps its reason and history, without a remaining amount', async () => {
    setup({
      orders: () => page([order({ status: 'cancelled', cancelReason: 'Khách đổi ý' })]),
      payments: () => page([payment(40)]),
    });
    expect(await screen.findByText('Đã thu 100.000đ')).toBeTruthy();
    expect(screen.getByText('Đã hủy')).toBeTruthy();
    expect(screen.getByText('Lý do hủy: Khách đổi ý')).toBeTruthy();
    expect(screen.getByText('Tiền mặt')).toBeTruthy();
    expect(text()).not.toContain('Còn nợ');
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
    expect(await screen.findByText('Đã thu 0đ')).toBeTruthy();
    expect(screen.getByText('Đã đảo')).toBeTruthy();
    expect(screen.getByText('Đảo thu')).toBeTruthy();
    expect(screen.getByText('Lý do: Ghi nhầm')).toBeTruthy();
    expect(screen.getByText('Còn nợ 500.000đ')).toBeTruthy();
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
    await screen.findByText('Công nợ hiện tại: 0đ');
    expect(text()).not.toContain('Đã thu');
    release(page([payment(41)]));
    expect(await screen.findByText('Đã thu 200.000đ')).toBeTruthy();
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
});
