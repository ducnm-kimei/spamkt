// @vitest-environment jsdom
// S33-05d; invariants 2, 11: returning order lines for balance, against a scripted API. A resend
// after an unknown result must repeat the same key and body, so the balance is never added twice.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import { resetQueryCache } from '../lib/query-provider';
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
const Q1 = uid(2);
const Q3 = uid(3);
const PRODUCT_LINE = uid(30);
const SERVICE_LINE = uid(31);
const RETURNS = `/customers/${ID}/orders/${ORDER}/returns`;
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const at = (branchId: string) => ({ ...ALL, all: false, branchIds: [branchId] });
const FULL = { 'customer.view': ALL, 'customer.refund': ALL, 'inventory.manage': ALL };
const RETRY_HINT = /Chưa rõ đã lưu hay chưa. Bấm Gửi lại/;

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
const payment = (amountVnd: number) => ({
  id: uid(40),
  orderId: ORDER,
  branchId: Q1,
  branchName: 'Cơ sở Q1',
  amountVnd,
  method: 'cash',
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: uid(1),
  actorName: 'Lan',
  createdAt: '2026-12-20T03:00:00.000Z',
  reversed: false,
});

interface Options {
  permissions?: Record<string, unknown>;
  order?: Record<string, unknown>;
  paidVnd?: number;
  /** Units of the product line already returned, read on every GET. */
  returned?: () => number;
  returns?: () => Response;
  post?: () => Response | Promise<Response>;
  /** While true every read fails like a dropped connection. */
  offline?: () => boolean;
  client?: QueryClient;
}
/** Stands for the customer profile, which drops the whole tab when one of its reads fails. */
function Profile() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setShown(!shown)}>
        Bật tắt tab
      </button>
      {shown ? <BillingTab customerId={ID} customerName="Chị Hà" /> : null}
    </>
  );
}
function setup(options: Options = {}) {
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.post?.() ?? json({}, 201);
    if (options.offline?.()) throw new TypeError('network');
    if (c.path === '/me') return json({ ...ownerMe, permissions: options.permissions ?? FULL });
    if (c.path === `/customers/${ID}/billing`)
      return json({
        orderedVnd: 450_000,
        collectedVnd: 450_000,
        debtVnd: 0,
        creditVnd: 0,
        creditAvailableVnd: 0,
      });
    if (c.path === `/customers/${ID}/orders`)
      return json({
        items: [
          {
            id: ORDER,
            branchId: Q1,
            branchName: 'Cơ sở Q1',
            status: 'active',
            cancelReason: null,
            version: 1,
            createdBy: uid(1),
            createdByName: null,
            createdAt: '2026-12-20T03:00:00.000Z',
            totalVnd: 450_000,
            items: [productLine],
            ...options.order,
          },
        ],
        nextCursor: null,
      });
    if (c.path === `/customers/${ID}/payments`)
      return json({ items: [payment(options.paidVnd ?? 450_000)], nextCursor: null });
    if (c.path === RETURNS) {
      const quantity = options.returned?.() ?? 0;
      return (
        options.returns?.() ??
        json({
          returned: quantity > 0 ? [{ orderItemId: PRODUCT_LINE, quantity }] : [],
          cancelBlockedBy: null,
          items: [],
          nextCursor: null,
        })
      );
    }
    return undefined;
  });
  renderScreen(<Profile />, options.client);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const posts = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const keys = (calls: Calls) => posts(calls).map((c) => c.headers['idempotency-key']);
const dialog = () => within(screen.getByRole('dialog'));
const field = (label: string) =>
  dialog().getByLabelText<HTMLInputElement | HTMLSelectElement>(label);
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const button = (name: string) => dialog().getByRole<HTMLButtonElement>('button', { name });
const press = (name: string) => userEvent.click(button(name));
const returnButton = () => screen.queryByRole('button', { name: 'Đổi trả' });

async function open() {
  await userEvent.click(await screen.findByRole('button', { name: 'Đổi trả' }));
}
async function openReady() {
  await open();
  await dialog().findByLabelText('Số lượng trả');
}
function fillProduct(quantity: string) {
  fill('Số lượng trả', quantity);
  fill('Xử lý hàng', 'discard');
  fill('Lý do', 'Khách dị ứng');
}

describe('the "Đổi trả" button', () => {
  it('shows with only customer.refund on a paid order', async () => {
    setup({ permissions: { 'customer.view': ALL, 'customer.refund': ALL } });
    expect(await screen.findByRole('button', { name: 'Đổi trả' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hủy đơn' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thu tiền' })).toBeNull();
  });

  // customer.order draws "Hủy đơn" or "Tạo đơn": once it shows, the permissions have loaded.
  it.each([
    ['without customer.refund', { permissions: { 'customer.view': ALL, 'customer.order': ALL } }],
    [
      'with customer.refund at another branch',
      {
        permissions: {
          'customer.view': ALL,
          'customer.order': ALL,
          'customer.refund': at(Q3),
        },
      },
    ],
    ['on a cancelled order', { order: { status: 'cancelled' } }],
    ['on a package-only order', { order: { items: [packageLine] } }],
  ])('is absent %s', async (_name, options: Options) => {
    setup({ permissions: { ...FULL, 'customer.order': ALL }, ...options });
    await screen.findByRole('button', { name: 'Tạo đơn' });
    await screen.findByText(/^Đã (thanh toán|thu) 450\.000đ$/);
    expect(returnButton()).toBeNull();
    expect(screen.queryByText('Thu đủ tiền mới đổi trả được.')).toBeNull();
  });

  it('is replaced by a reminder while the order is not fully paid', async () => {
    setup({ paidVnd: 200_000 });
    expect(await screen.findByText('Thu đủ tiền mới đổi trả được.')).toBeTruthy();
    expect(returnButton()).toBeNull();
  });

  it('shows with customer.refund at the branch of the order', async () => {
    setup({ permissions: { 'customer.view': ALL, 'customer.refund': at(Q1) } });
    expect(await screen.findByRole('button', { name: 'Đổi trả' })).toBeTruthy();
  });
});

describe('return order dialog', () => {
  it('suggests the sale price and sends one POST with a key', async () => {
    const calls = setup({ returned: () => 1 });
    await openReady();
    expect(dialog().getByRole('group', { name: 'Serum C' })).toBeTruthy();
    expect(dialog().getByText('Đã mua 3, đã trả 1, còn trả được 2')).toBeTruthy();
    expect(field('Số lượng trả').value).toBe('');
    fill('Số lượng trả', '2');
    expect(field('Giá trị đổi (đ)').value).toBe('300000');
    expect(dialog().getByText('Gợi ý theo giá bán: 300.000đ')).toBeTruthy();
    expect(dialog().getByText('Cộng vào số dư: 300.000đ')).toBeTruthy();
    fill('Xử lý hàng', 'restock');
    fill('Lý do', '  Khách dị ứng ');
    await press('Xác nhận đổi trả');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]).toMatchObject({
      path: RETURNS,
      body: {
        reason: 'Khách dị ứng',
        lines: [{ orderItemId: PRODUCT_LINE, quantity: 2, valueVnd: 300_000, handling: 'restock' }],
      },
    });
    expect(keys(calls)[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByText('Đã đổi trả')).toBeTruthy();
  });

  it('returns a service without asking how to handle goods', async () => {
    const calls = setup({ order: { items: [serviceLine], totalVnd: 450_000 } });
    await openReady();
    expect(dialog().queryByLabelText('Xử lý hàng')).toBeNull();
    fill('Số lượng trả', '1');
    fill('Lý do', 'Không làm nữa');
    await press('Xác nhận đổi trả');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body.lines).toEqual([
      { orderItemId: SERVICE_LINE, quantity: 1, valueVnd: 500_000, handling: null },
    ]);
  });

  it('keeps an edited value when the quantity changes', async () => {
    setup();
    await openReady();
    fill('Số lượng trả', '1');
    fill('Giá trị đổi (đ)', '100.000');
    fill('Số lượng trả', '2');
    expect(field('Giá trị đổi (đ)').value).toBe('100.000');
    expect(dialog().getByText('Cộng vào số dư: 100.000đ')).toBeTruthy();
  });

  it('accepts a value of 0 and says the return is final and never paid in cash', async () => {
    const calls = setup();
    await openReady();
    expect(dialog().getByText('Số dư chỉ dùng để mua tại spa, không hoàn tiền mặt.')).toBeTruthy();
    expect(
      dialog().getByText('Đổi trả xong không hoàn tác được và đơn không hủy được nữa.'),
    ).toBeTruthy();
    fillProduct('1');
    fill('Giá trị đổi (đ)', '0');
    await press('Xác nhận đổi trả');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body.lines).toMatchObject([{ valueVnd: 0 }]);
  });

  it.each([
    ['no quantity', () => fill('Số lượng trả', '')],
    ['more than what is left', () => fill('Số lượng trả', '4')],
    ['no handling', () => fill('Xử lý hàng', '')],
    ['no reason', () => fill('Lý do', '  ')],
  ])('sends nothing with %s', async (_name, spoil) => {
    const calls = setup();
    await openReady();
    fillProduct('1');
    spoil();
    await press('Xác nhận đổi trả');
    expect(dialog().getByRole('alert').textContent).toContain(
      'Nhập số lượng, giá trị, xử lý hàng và lý do.',
    );
    expect(posts(calls)).toHaveLength(0);
  });

  it('shows no fields for a line already returned in full', async () => {
    setup({ returned: () => 3 });
    await open();
    expect(await dialog().findByText('Đã trả hết')).toBeTruthy();
    expect(dialog().queryByLabelText('Số lượng trả')).toBeNull();
    expect(dialog().queryByLabelText('Giá trị đổi (đ)')).toBeNull();
    expect(dialog().queryByLabelText('Xử lý hàng')).toBeNull();
  });

  it.each([
    ['no stock permission', {}, false],
    ['a stock permission at another branch', { 'inventory.manage': at(Q3) }, false],
    ['inventory.view at the branch of the order', { 'inventory.view': at(Q1) }, true],
  ])('with %s, restock is offered: %#', async (_name, stock, offered) => {
    setup({ permissions: { 'customer.view': ALL, 'customer.refund': ALL, ...stock } });
    await openReady();
    const options = within(field('Xử lý hàng'))
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).toEqual(
      offered ? ['Chọn cách xử lý', 'Nhập kho lại', 'Huỷ hàng'] : ['Chọn cách xử lý', 'Huỷ hàng'],
    );
    expect(dialog().queryAllByText(/^Bạn không có quyền kho/)).toHaveLength(offered ? 0 : 1);
  });

  it('sends one POST for two clicks and locks the fields meanwhile', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ post: () => new Promise<Response>((done) => (resolve = done)) });
    await openReady();
    fillProduct('1');
    await userEvent.dblClick(button('Xác nhận đổi trả'));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(field('Số lượng trả').matches(':disabled')).toBe(true);
    await press('Xác nhận đổi trả');
    expect(posts(calls)).toHaveLength(1);
    resolve(json({}, 201));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['nothing was saved', 0],
    ['the first try was saved and nothing is left to return', 3],
  ])('resends the same key and body after a network error when %s', async (_name, after) => {
    let returned = 0;
    let tries = 0;
    const calls = setup({
      returned: () => returned,
      post: () => {
        tries += 1;
        if (tries > 1) return json({}, 200);
        returned = after;
        throw new TypeError('network');
      },
    });
    await openReady();
    fillProduct('3');
    await press('Xác nhận đổi trả');

    expect(await dialog().findByText(RETRY_HINT)).toBeTruthy();
    // Wait for the refetched count: the resend must not be rebuilt from it.
    await dialog().findByText(`Đã mua 3, đã trả ${after}, còn trả được ${3 - after}`);
    for (const label of ['Số lượng trả', 'Giá trị đổi (đ)', 'Xử lý hàng', 'Lý do'])
      expect(field(label).matches(':disabled')).toBe(true);
    expect(dialog().getByText('Cộng vào số dư: 450.000đ')).toBeTruthy();
    await press('Gửi lại');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(2);
    expect(posts(calls)[1]!.body).toEqual(posts(calls)[0]!.body);
    expect(keys(calls)[0]).toBeTruthy();
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
  });

  it('can still resend when the refetch of the returns fails too', async () => {
    let down = false;
    const calls = setup({
      returns: () =>
        down
          ? problem(500, 'INTERNAL_ERROR')
          : json({ returned: [], cancelBlockedBy: null, items: [], nextCursor: null }),
      post: () => {
        if (down) return json({}, 200);
        down = true;
        return problem(503, 'SERVICE_UNAVAILABLE');
      },
    });
    await openReady();
    fillProduct('1');
    await press('Xác nhận đổi trả');
    await dialog().findByText('Không tải được lịch sử đổi trả.');
    await press('Gửi lại');
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
  });

  it('keeps the dialog and its key when the whole tab fails to refetch', async () => {
    let offline = false;
    let tries = 0;
    const calls = setup({
      offline: () => offline,
      post: () => {
        tries += 1;
        offline = tries === 1;
        if (offline) throw new TypeError('network');
        return json({}, 200);
      },
    });
    await openReady();
    fillProduct('2');
    await press('Xác nhận đổi trả');
    await screen.findByText('Không tải được đơn và khoản thu.');
    expect(dialog().getByText(RETRY_HINT)).toBeTruthy();
    await press('Gửi lại');
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)[1]!.body).toEqual(posts(calls)[0]!.body);
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
  });

  it('unlocks the form after a refusal and sends the edited body with a new key', async () => {
    let returned = 0;
    let tries = 0;
    const calls = setup({
      returned: () => returned,
      post: () => {
        tries += 1;
        if (tries > 1) return json({}, 201);
        returned = 1;
        return problem(409, 'RETURN_QUANTITY_EXCEEDED');
      },
    });
    await openReady();
    fillProduct('3');
    await press('Xác nhận đổi trả');
    expect(await dialog().findByText('Số lượng trả nhiều hơn số còn trả được.')).toBeTruthy();
    await dialog().findByText('Đã mua 3, đã trả 1, còn trả được 2');
    expect(field('Số lượng trả').matches(':disabled')).toBe(false);
    fill('Số lượng trả', '2');
    await press('Xác nhận đổi trả');
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)[1]!.body.lines).toMatchObject([{ quantity: 2, valueVnd: 300_000 }]);
    expect(keys(calls)[1]).not.toBe(keys(calls)[0]);
  });

  it('cannot send while the returns failed to load, and "Thử lại" reads them again', async () => {
    let fail = true;
    const calls = setup({
      returns: () =>
        fail
          ? problem(500, 'INTERNAL_ERROR')
          : json({ returned: [], cancelBlockedBy: null, items: [], nextCursor: null }),
    });
    await open();
    await dialog().findByText('Không tải được lịch sử đổi trả.');
    expect(button('Xác nhận đổi trả').disabled).toBe(true);
    fail = false;
    await press('Thử lại');
    await dialog().findByLabelText('Số lượng trả');
    expect(button('Xác nhận đổi trả').disabled).toBe(false);
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('an unconfirmed return', () => {
  const lost = () => {
    throw new TypeError('network');
  };
  /** Answers each POST in turn, then 201. */
  const script = (...answers: (() => Response | Promise<Response>)[]) => {
    let tries = 0;
    return () => (answers[tries++] ?? (() => json({}, 201)))();
  };
  // Hidden while the dialog is open: a modal dialog in a browser, not in jsdom.
  const toggleTab = () => fireEvent.click(screen.getByText('Bật tắt tab'));
  const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  async function sendLost() {
    await openReady();
    fillProduct('2');
    fill('Giá trị đổi (đ)', '250.000');
    await press('Xác nhận đổi trả');
    await dialog().findByRole('button', { name: 'Gửi lại' });
  }
  async function expectLocked() {
    expect(await dialog().findByText(RETRY_HINT)).toBeTruthy();
    const values = {
      'Số lượng trả': '2',
      'Giá trị đổi (đ)': '250000',
      'Xử lý hàng': 'discard',
      'Lý do': 'Khách dị ứng',
    };
    for (const [label, value] of Object.entries(values)) {
      expect(field(label).matches(':disabled')).toBe(true);
      expect(field(label).value).toBe(value);
    }
    expect(button('Gửi lại').disabled).toBe(false);
  }
  async function expectFresh() {
    await dialog().findByLabelText('Số lượng trả');
    expect(field('Số lượng trả').value).toBe('');
    expect(field('Lý do').value).toBe('');
    expect(field('Số lượng trả').matches(':disabled')).toBe(false);
    expect(dialog().queryByText(RETRY_HINT)).toBeNull();
    expect(button('Xác nhận đổi trả')).toBeTruthy();
  }
  function expectSameRequest(calls: Calls, count: number) {
    expect(posts(calls)).toHaveLength(count);
    expect(keys(calls)[0]).toBeTruthy();
    expect(new Set(keys(calls)).size).toBe(1);
    for (const call of posts(calls)) expect(call.body).toEqual(posts(calls)[0]!.body);
  }

  it.each([
    [429, 'RATE_LIMITED'],
    [408, 'INTERNAL_ERROR'],
    [403, 'FORBIDDEN'],
  ])('stays locked when the resend is answered %i', async (status, code) => {
    // The first try was saved: everything is returned by the time the counts are read again.
    let returned = 0;
    const calls = setup({
      returned: () => returned,
      post: script(
        () => {
          returned = 3;
          return lost();
        },
        () => problem(status, code),
      ),
    });
    await sendLost();
    await dialog().findByText('Đã mua 3, đã trả 3, còn trả được 0');
    await press('Gửi lại');
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    await dialog().findByRole('button', { name: 'Gửi lại' });
    await expectLocked();
    await press('Gửi lại');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectSameRequest(calls, 3);
  });

  it.each([
    ['cancel', () => press('Hủy')],
    [
      'Escape',
      () => {
        // The browser then closes the element itself, jsdom does not.
        const element = screen.getByRole<HTMLDialogElement>('dialog');
        if (fireEvent(element, new Event('cancel', { cancelable: true }))) element.close();
      },
    ],
    ['the × button', () => press('Đóng')],
  ])('survives closing the dialog with %s, then a fresh form follows', async (_name, close) => {
    const client = newClient();
    const calls = setup({ client, post: script(lost) });
    await sendLost();
    await close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(
      client.getQueryCache().find({ queryKey: ['billing-pending-return', ORDER] })?.gcTime,
    ).toBe(Infinity);
    await open();
    await expectLocked();
    await press('Gửi lại');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectSameRequest(calls, 2);

    await open();
    await expectFresh();
  });

  it('survives the tab being unmounted and works while the returns fail to load', async () => {
    let down = false;
    const calls = setup({
      returns: () =>
        down
          ? problem(500, 'INTERNAL_ERROR')
          : json({ returned: [], cancelBlockedBy: null, items: [], nextCursor: null }),
      post: script(() => {
        down = true;
        return lost();
      }),
    });
    await sendLost();
    toggleTab();
    expect(screen.queryByRole('dialog')).toBeNull();
    toggleTab();
    await open();
    await expectLocked();
    await press('Gửi lại');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectSameRequest(calls, 2);
  });

  it('is kept while its first request is still in flight, and dropped by its late answer', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ post: () => new Promise<Response>((done) => (resolve = done)) });
    await openReady();
    fillProduct('2');
    fill('Giá trị đổi (đ)', '250.000');
    await press('Xác nhận đổi trả');
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    toggleTab();
    toggleTab();
    await open();
    await expectLocked();
    resolve(json({}, 201));
    await dialog().findByRole('button', { name: 'Xác nhận đổi trả' });
    await expectFresh();
  });

  it('is dropped by a refusal: the form opens up and the next POST has a new key', async () => {
    const calls = setup({
      post: script(lost, () => problem(409, 'RETURN_QUANTITY_EXCEEDED')),
    });
    await sendLost();
    await press('Hủy');
    await open();
    await expectLocked();
    await press('Gửi lại');
    expect(await dialog().findByText('Số lượng trả nhiều hơn số còn trả được.')).toBeTruthy();
    expect(dialog().queryByText(RETRY_HINT)).toBeNull();
    expect(field('Số lượng trả').matches(':disabled')).toBe(false);
    expect(field('Số lượng trả').value).toBe('2');
    fill('Số lượng trả', '1');
    await press('Xác nhận đổi trả');
    await waitFor(() => expect(posts(calls)).toHaveLength(3));
    expect(posts(calls)[2]!.body.lines).toMatchObject([{ quantity: 1 }]);
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
    expect(keys(calls)[2]).not.toBe(keys(calls)[0]);
  });

  it('is dropped with the session', async () => {
    const client = newClient();
    setup({ client, post: script(lost) });
    await sendLost();
    toggleTab();
    resetQueryCache(client);
    toggleTab();
    await open();
    await expectFresh();
  });

  it('is not needed to see that nothing is left: the submit is disabled', async () => {
    setup({ returned: () => 3 });
    await open();
    await dialog().findByText('Đã trả hết');
    expect(button('Xác nhận đổi trả').disabled).toBe(true);
  });
});
