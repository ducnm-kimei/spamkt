// @vitest-environment jsdom
// S32-06b; invariants 2, 11: selling vouchers from the "Đơn & thu" tab against a scripted API.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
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
const BRANCH = uid(2);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const option = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  name: `Voucher ${n}`,
  faceValueVnd: 1_000_000,
  salePriceVnd: 900_000,
  validDays: 90,
  ...over,
});
const OPTIONS = [
  option(1),
  option(2, { salePriceVnd: 400_000, faceValueVnd: 500_000, validDays: null }),
];

interface Options {
  permissions?: string[];
  orders?: unknown[];
  options?: () => Response;
  post?: () => Response;
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries(
    (options.permissions ?? ['customer.view', 'customer.order']).map((p) => [p, ALL]),
  );
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.post?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === '/voucher-options') return options.options?.() ?? json({ items: OPTIONS });
    if (c.path === `/customers/${ID}/billing`)
      return json({
        orderedVnd: 0,
        collectedVnd: 0,
        debtVnd: 0,
        creditVnd: 0,
        creditAvailableVnd: 0,
      });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: options.orders ?? [], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`) return json({ items: [], nextCursor: null });
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const posts = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const reads = (calls: Calls) => calls.filter((c) => c.path === '/voucher-options');
const dialog = () => within(screen.getByRole('dialog'));
const pick = (line: number, id: string) =>
  fireEvent.change(dialog().getByLabelText(`Voucher dòng ${line}`), { target: { value: id } });
const selected = (line: number) =>
  (dialog().getByLabelText(`Voucher dòng ${line}`) as HTMLSelectElement).value;
const submit = () => userEvent.click(dialog().getByRole('button', { name: 'Tạo đơn voucher' }));
const submitButton = () => dialog().getByRole('button', { name: 'Tạo đơn voucher' });
const openButton = () => screen.findByRole('button', { name: 'Bán voucher' });
async function open() {
  await userEvent.click(await openButton());
  await dialog().findByRole('option', { name: 'Voucher 1' });
}

describe('sell voucher button', () => {
  it('is absent without customer.order', async () => {
    const calls = setup({ permissions: ['customer.view', 'customer.payment'] });
    await screen.findByText('Chưa có đơn nào');
    expect(screen.queryByRole('button', { name: 'Bán voucher' })).toBeNull();
    expect(reads(calls)).toHaveLength(0);
  });

  it('needs no customer.payment: no collect button, options read only on open', async () => {
    const calls = setup();
    await openButton();
    expect(screen.queryByRole('button', { name: 'Thu tiền' })).toBeNull();
    expect(reads(calls)).toHaveLength(0);
    await open();
    expect(reads(calls)).toHaveLength(1);
  });
});

describe('sell voucher dialog', () => {
  it('sends one POST with catalogue prices; a voucher may repeat', async () => {
    const calls = setup();
    await open();
    pick(1, uid(1));
    expect(dialog().getByText('Mệnh giá 1.000.000đ')).toBeTruthy();
    expect(dialog().getByText('Giá bán 900.000đ')).toBeTruthy();
    expect(dialog().getByText('Hạn 90 ngày kể từ lúc mua')).toBeTruthy();
    expect(dialog().getByText('Số dư chỉ cộng khi đơn được trả đủ.')).toBeTruthy();
    expect(dialog().queryByRole('textbox')).toBeNull();
    await userEvent.click(dialog().getByRole('button', { name: 'Thêm dòng' }));
    pick(2, uid(1));
    expect(dialog().getByText('Tổng: 1.800.000đ')).toBeTruthy();
    await submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]!.path).toBe(`/customers/${ID}/orders`);
    const line = { kind: 'voucher', voucherId: uid(1), unitPriceVnd: 900_000 };
    expect(posts(calls)[0]!.body).toEqual({ branchId: BRANCH, items: [line, line] });
  });

  it('shows no expiry, removes a line and refuses an unpicked line', async () => {
    const calls = setup();
    await open();
    pick(1, uid(2));
    expect(dialog().getByText('Không hạn')).toBeTruthy();
    expect(dialog().queryByRole('button', { name: /^Xóa dòng/ })).toBeNull();
    await userEvent.click(dialog().getByRole('button', { name: 'Thêm dòng' }));
    await submit();
    expect(dialog().getByText('Mỗi dòng cần chọn một voucher.')).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
    await userEvent.click(dialog().getByRole('button', { name: 'Xóa dòng 2' }));
    await submit();
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
  });

  it('keeps at most 20 lines', async () => {
    setup();
    await open();
    const add = dialog().getByRole('button', { name: 'Thêm dòng' });
    for (let i = 1; i < 20; i += 1) fireEvent.click(add);
    expect(dialog().queryByRole('button', { name: 'Thêm dòng' })).toBeNull();
  });

  it('no voucher on sale: a notice and no submit', async () => {
    setup({ options: () => json({ items: [] }) });
    await userEvent.click(await openButton());
    expect(await dialog().findByText('Chưa có voucher đang bán.')).toBeTruthy();
    expect(submitButton()).toHaveProperty('disabled', true);
  });

  it('a failed read: a notice and no submit', async () => {
    setup({ options: () => problem(403, 'PERMISSION_DENIED') });
    await userEvent.click(await openButton());
    expect(await dialog().findByText(/Không tải được danh sách voucher/)).toBeTruthy();
    expect(submitButton()).toHaveProperty('disabled', true);
  });

  it('409 price changed: a message and the new price', async () => {
    let price = 900_000;
    const calls = setup({
      options: () => json({ items: [option(1, { salePriceVnd: price })] }),
      post: () => {
        price = 950_000;
        return problem(409, 'ORDER_VOUCHER_PRICE_CHANGED');
      },
    });
    await open();
    pick(1, uid(1));
    await submit();
    expect(await dialog().findByText(/Giá voucher vừa thay đổi/)).toBeTruthy();
    expect(await dialog().findByText('Giá bán 950.000đ')).toBeTruthy();
    expect(reads(calls)).toHaveLength(2);
    expect(selected(1)).toBe(uid(1));
  });

  it('422 unavailable: the lost voucher is unpicked', async () => {
    let items = OPTIONS;
    const calls = setup({
      options: () => json({ items }),
      post: () => {
        items = [OPTIONS[1]!];
        return problem(422, 'ORDER_VOUCHER_UNAVAILABLE');
      },
    });
    await open();
    pick(1, uid(1));
    await submit();
    expect(await dialog().findByText('Có voucher không còn bán.')).toBeTruthy();
    await waitFor(() => expect(selected(1)).toBe(''));
    expect(reads(calls)).toHaveLength(2);
    await submit();
    expect(dialog().getByText('Mỗi dòng cần chọn một voucher.')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
  });

  it('403 on the order shows the error and keeps the dialog', async () => {
    setup({ post: () => problem(403, 'PERMISSION_DENIED') });
    await open();
    pick(1, uid(1));
    await submit();
    expect(await dialog().findByText('Bạn không có quyền làm việc này.')).toBeTruthy();
  });
});
