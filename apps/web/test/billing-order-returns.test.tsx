// @vitest-environment jsdom
// S33-05c; invariant 2: the return history of an order, the product lines and the reasons a cancel
// is refused (Q-106), against a scripted API.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import {
  json,
  managerMe,
  mockApi,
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

const ID = uid(70);
const ORDER = uid(20);
const PRODUCT_LINE = uid(30);
const SERVICE_LINE = uid(31);
const RETURNS = `/customers/${ID}/orders/${ORDER}/returns`;
const CANCEL = `/customers/${ID}/orders/${ORDER}/cancel`;
const ALL = { all: true, branchIds: [], assigned: false, own: false };

const line = (over: Record<string, unknown>) => ({
  id: SERVICE_LINE,
  kind: 'service',
  serviceId: null,
  serviceName: null,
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
  ...over,
});
const productLine = line({
  id: PRODUCT_LINE,
  kind: 'product',
  productId: uid(50),
  productName: 'Serum C',
  unitPriceVnd: 150_000,
  quantity: 3,
});
const serviceLine = line({ serviceId: uid(51), serviceName: 'Peel da' });
const packageLine = line({
  id: uid(32),
  kind: 'package',
  customerPackageId: uid(52),
  packageTitle: 'Gói 10 buổi',
});
const voucherLine = line({
  id: uid(33),
  kind: 'voucher',
  voucherId: uid(53),
  voucherName: 'Voucher 7 triệu',
  faceValueVnd: 700_000,
});
const order = (over: Record<string, unknown> = {}) => ({
  id: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  version: 1,
  createdBy: uid(1),
  createdByName: null,
  createdAt: '2026-12-20T03:00:00.000Z',
  totalVnd: 450_000,
  items: [productLine],
  ...over,
});
const payment = {
  id: uid(40),
  orderId: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  amountVnd: 200_000,
  method: 'cash',
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: uid(1),
  actorName: 'Lan',
  createdAt: '2026-12-20T03:00:00.000Z',
  reversed: false,
};
const entry = (over: Record<string, unknown> = {}) => ({
  id: uid(60),
  orderItemId: PRODUCT_LINE,
  quantity: 1,
  valueVnd: 120_000,
  handling: 'restock',
  reason: 'Khách dị ứng mùi',
  actorName: 'Minh',
  createdAt: '2026-12-22T03:00:00.000Z',
  ...over,
});
const returnsBody = (over: Record<string, unknown> = {}) => ({
  returned: [],
  cancelBlockedBy: null,
  items: [],
  nextCursor: null,
  ...over,
});

interface Options {
  permissions?: string[];
  order?: Record<string, unknown>;
  returns?: (c: Call) => Response;
  post?: () => Response;
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries(
    (options.permissions ?? ['customer.view', 'customer.order', 'customer.payment']).map((p) => [
      p,
      ALL,
    ]),
  );
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.post?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...managerMe, permissions });
    if (c.path === `/customers/${ID}/billing`)
      return json({
        orderedVnd: 450_000,
        collectedVnd: 200_000,
        debtVnd: 250_000,
        creditVnd: 0,
        creditAvailableVnd: 0,
      });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: [order(options.order)], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`) return json({ items: [payment], nextCursor: null });
    if (c.path === RETURNS) return options.returns?.(c) ?? json(returnsBody());
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const reads = (calls: Calls) => calls.filter((c) => c.path === RETURNS);
const posts = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const orderCard = async () => within(await screen.findByRole('group', { name: /^Đơn #/ }));
const toggle = () => screen.findByRole('button', { name: 'Lịch sử đổi trả' });
const openHistory = async () => userEvent.click(await toggle());

describe('order return history', () => {
  it('reads nothing until it is opened, then reads the order once', async () => {
    const calls = setup();
    const button = await toggle();
    await screen.findByText('Đã thanh toán 200.000đ');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(reads(calls)).toHaveLength(0);

    await userEvent.click(button);
    expect(await screen.findByText('Chưa đổi trả lần nào.')).toBeTruthy();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(reads(calls)).toHaveLength(1);
  });

  it('shows the returned count, value, handling, actor and reason of a product', async () => {
    setup({
      returns: () =>
        json(
          returnsBody({
            returned: [{ orderItemId: PRODUCT_LINE, quantity: 1 }],
            items: [entry()],
          }),
        ),
    });
    await openHistory();
    expect(await screen.findByText('Serum C: đã trả 1/3')).toBeTruthy();
    expect(screen.getByText('× 1')).toBeTruthy();
    expect(screen.getByText('120.000đ')).toBeTruthy();
    expect(screen.getByText('Nhập kho lại')).toBeTruthy();
    expect(screen.getByText('Minh')).toBeTruthy();
    expect(screen.getByText('Lý do: Khách dị ứng mùi')).toBeTruthy();
  });

  it('shows no handling label for a returned service', async () => {
    setup({
      order: { items: [serviceLine] },
      returns: () =>
        json(
          returnsBody({
            returned: [{ orderItemId: SERVICE_LINE, quantity: 1 }],
            items: [entry({ orderItemId: SERVICE_LINE, handling: null })],
          }),
        ),
    });
    await openHistory();
    expect(await screen.findByText('Peel da: đã trả 1/1')).toBeTruthy();
    expect(screen.queryByText('Nhập kho lại')).toBeNull();
    expect(screen.queryByText('Huỷ hàng')).toBeNull();
  });

  it('keeps the summary when "Xem thêm" reads the next page with the cursor', async () => {
    const returned = [{ orderItemId: PRODUCT_LINE, quantity: 2 }];
    const calls = setup({
      returns: (c) =>
        json(
          c.search.includes('cursor=r2')
            ? returnsBody({
                returned,
                items: [entry({ id: uid(61), handling: 'discard', reason: 'Vỡ nắp' })],
              })
            : returnsBody({ returned, items: [entry()], nextCursor: 'r2' }),
        ),
    });
    await openHistory();
    expect(await screen.findByText('Serum C: đã trả 2/3')).toBeTruthy();
    expect(screen.queryByText('Lý do: Vỡ nắp')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    expect(await screen.findByText('Lý do: Vỡ nắp')).toBeTruthy();
    expect(screen.getByText('Huỷ hàng')).toBeTruthy();
    expect(screen.getByText('Lý do: Khách dị ứng mùi')).toBeTruthy();
    expect(screen.getAllByText('Serum C: đã trả 2/3')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
    expect(reads(calls).filter((c) => c.search.includes('cursor=r2'))).toHaveLength(1);
  });

  it('a failed read can be retried and does not hide the money of the tab', async () => {
    let failing = true;
    setup({ returns: () => (failing ? problem(500, 'INTERNAL') : json(returnsBody())) });
    await openHistory();
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText('Không tải được lịch sử đổi trả.')).toBeTruthy();
    expect(screen.getByText('Đã thanh toán 200.000đ')).toBeTruthy();

    failing = false;
    await userEvent.click(alert.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Chưa đổi trả lần nào.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('falls back to a label when the returned line is not in the order', async () => {
    setup({
      returns: () =>
        json(
          returnsBody({
            returned: [{ orderItemId: uid(99), quantity: 1 }],
            items: [entry({ orderItemId: uid(99) })],
          }),
        ),
    });
    await openHistory();
    expect(await screen.findByText('Dịch vụ')).toBeTruthy();
    expect(screen.getByText('Lý do: Khách dị ứng mùi')).toBeTruthy();
    expect(screen.queryByText(/đã trả/)).toBeNull();
  });

  it.each([
    ['package', packageLine],
    ['voucher', voucherLine],
  ])('an order with only a %s has no history button', async (_name, item) => {
    setup({ order: { items: [item] } });
    await (await orderCard()).findByText('Đã thanh toán 200.000đ');
    expect(screen.queryByRole('button', { name: 'Lịch sử đổi trả' })).toBeNull();
  });

  it('a cancelled order keeps its history for a viewer', async () => {
    setup({
      permissions: ['customer.view'],
      order: { status: 'cancelled', cancelReason: 'Khách đổi ý' },
    });
    expect((await orderCard()).getByText('Lý do hủy: Khách đổi ý')).toBeTruthy();
    expect(await toggle()).toBeTruthy();
  });
});

describe('product order line', () => {
  it('shows the product name, the quantity and the line total', async () => {
    setup();
    const card = await orderCard();
    expect(card.getByText('Serum C')).toBeTruthy();
    expect(card.getByText('× 3')).toBeTruthy();
    expect(card.getByText('450.000đ')).toBeTruthy();
    expect(card.queryByText('150.000đ')).toBeNull();
    expect(card.queryByText('Dịch vụ')).toBeNull();
  });

  it('falls back to the product label and shows no quantity for a single item', async () => {
    setup({ order: { items: [{ ...productLine, productName: null, quantity: 1 }] } });
    const card = await orderCard();
    expect(card.getByText('Sản phẩm')).toBeTruthy();
    expect(card.getByText('150.000đ')).toBeTruthy();
    expect(card.queryByText(/^×/)).toBeNull();
  });
});

describe('cancel an order that has returns or converted sessions', () => {
  const dialog = () => within(screen.getByRole('dialog'));
  const confirm = () => dialog().getByRole('button', { name: 'Xác nhận hủy' });
  const openCancel = async () => {
    const button = await screen.findByRole('button', { name: 'Hủy đơn' });
    await waitFor(() => expect(button).toHaveProperty('disabled', false));
    await userEvent.click(button);
  };
  const fillReason = () =>
    fireEvent.change(dialog().getByLabelText('Lý do'), { target: { value: 'Nhập nhầm' } });
  const RETURNED = 'Đơn đã có đổi trả nên không hủy được.';

  it.each([
    ['returned', productLine, RETURNED],
    [
      'converted',
      packageLine,
      'Gói của đơn có buổi đã quy đổi. Hoàn quy đổi ở tab Liệu trình trước khi hủy đơn.',
    ],
  ])('%s: says why, blocks the confirm and sends nothing', async (reason, item, message) => {
    const calls = setup({
      order: { items: [item] },
      returns: () => json(returnsBody({ cancelBlockedBy: reason })),
    });
    await openCancel();
    expect(await dialog().findByText(message)).toBeTruthy();
    expect(confirm()).toHaveProperty('disabled', true);
    expect(dialog().queryByRole('checkbox')).toBeNull();
    expect(dialog().queryByText('Gói liệu trình không bị hủy theo đơn.')).toBeNull();
    fillReason();
    await userEvent.click(confirm());
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([
    ['nothing blocks it', () => json(returnsBody())],
    ['the returns cannot be read', () => problem(500, 'INTERNAL')],
  ])('cancels as before when %s', async (_name, returns) => {
    const calls = setup({ returns });
    await openCancel();
    await waitFor(() => expect(reads(calls)).toHaveLength(1));
    expect(dialog().getByRole('checkbox', { name: /Hoàn lại 200\.000đ/ })).toBeTruthy();
    expect(dialog().queryByRole('alert')).toBeNull();
    expect(confirm()).toHaveProperty('disabled', false);
    fillReason();
    await userEvent.click(confirm());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]!.path).toBe(CANCEL);
    expect(posts(calls)[0]!.body).toEqual({ reason: 'Nhập nhầm', reversePayments: true });
  });

  it('a 409 shows the error, then the reason once the returns are read again', async () => {
    let refused = false;
    const calls = setup({
      returns: () => json(returnsBody({ cancelBlockedBy: refused ? 'returned' : null })),
      post: () => {
        refused = true;
        return problem(409, 'ORDER_NOT_EDITABLE');
      },
    });
    await openCancel();
    await waitFor(() => expect(reads(calls)).toHaveLength(1));
    fillReason();
    await userEvent.click(confirm());
    expect(await dialog().findByText(/không còn sửa được/)).toBeTruthy();
    expect(await dialog().findByText(RETURNED)).toBeTruthy();
    expect(confirm()).toHaveProperty('disabled', true);
    expect(posts(calls)).toHaveLength(1);
  });
});
