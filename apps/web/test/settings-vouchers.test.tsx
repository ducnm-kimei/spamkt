// @vitest-environment jsdom
// S32-06b: Cài đặt › Voucher against a scripted API (invariant 2: scope `all` of booking.settings).
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VoucherSettingsPage } from '../components/settings/vouchers/voucher-settings-page';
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

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const BRANCH_SCOPE = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const voucher = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  name: `Voucher ${n}`,
  faceValueVnd: 1_000_000,
  salePriceVnd: 900_000,
  validDays: 90,
  sortOrder: 0,
  status: 'active',
  version: 3,
  updatedAt: '2026-12-20T03:00:00.000Z',
  warnings: [] as string[],
  ...over,
});

interface Options {
  permissions?: Record<string, unknown>;
  list?: () => unknown[];
  write?: (c: Call) => Response;
}
function setup(options: Options = {}) {
  const permissions = options.permissions ?? { 'booking.settings': ALL };
  const calls = mockApi((c) => {
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.method !== 'GET') return options.write?.(c) ?? json(voucher(99), 201);
    if (c.path === '/vouchers') return json({ items: options.list?.() ?? [] });
    return undefined;
  });
  renderScreen(<VoucherSettingsPage />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const writes = (calls: Calls) => calls.filter((c) => c.method !== 'GET');
const reads = (calls: Calls) => calls.filter((c) => c.path === '/vouchers' && c.method === 'GET');
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const value = (label: string) => (dialog().getByLabelText(label) as HTMLInputElement).value;
const save = () => userEvent.click(dialog().getByRole('button', { name: 'Lưu' }));
const row = async (name: string) =>
  within((await screen.findByRole('heading', { name })).closest('li')!);
const openAdd = async () => {
  const add = await screen.findByRole('button', { name: 'Thêm voucher' });
  await waitFor(() => expect(add).toHaveProperty('disabled', false));
  await userEvent.click(add);
};
const fillDraft = (face: string, sale: string, days: string) => {
  fill('Tên voucher', 'Voucher 1 triệu');
  fill('Mệnh giá (đ)', face);
  fill('Giá bán (đ)', sale);
  fill('Số ngày dùng (để trống nếu không hạn)', days);
};
const WARNING = /Giá bán cao hơn mệnh giá/;

describe('voucher settings access', () => {
  it.each([
    ['branch scope', { 'booking.settings': BRANCH_SCOPE }],
    ['no permission', { 'customer.view': ALL }],
  ])('%s: forbidden and no GET /vouchers', async (_, permissions) => {
    const calls = setup({ permissions });
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/vouchers')).toBe(false);
  });
});

describe('voucher catalogue', () => {
  it('reads archived vouchers too and shows the empty state', async () => {
    const calls = setup();
    expect(await screen.findByText('Chưa có voucher nào.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Voucher (0/100 đang bán)' })).toBeTruthy();
    expect(reads(calls)[0]!.search).toBe('?includeArchived=true');
  });

  it('filters by status; an archived voucher has no edit button', async () => {
    setup({ list: () => [voucher(1), voucher(2, { status: 'archived' })] });
    expect((await row('Voucher 1')).getByRole('button', { name: 'Sửa' })).toBeTruthy();
    expect(screen.queryByText('Voucher 2')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Voucher (1/100 đang bán)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Trạng thái voucher'), {
      target: { value: 'archived' },
    });
    const archived = await row('Voucher 2');
    expect(archived.queryByRole('button', { name: 'Sửa' })).toBeNull();
    expect(archived.getByRole('button', { name: 'Khôi phục' })).toBeTruthy();
    expect(screen.queryByText('Voucher 1')).toBeNull();
  });

  it('flags a row whose sale price is above the face value', async () => {
    setup({
      list: () => [
        voucher(1),
        voucher(2, { salePriceVnd: 1_200_000, warnings: ['SALE_PRICE_ABOVE_FACE_VALUE'] }),
      ],
    });
    expect((await row('Voucher 2')).getByText(WARNING)).toBeTruthy();
    expect((await row('Voucher 1')).queryByText(WARNING)).toBeNull();
  });

  it('cannot add past 100 active vouchers', async () => {
    setup({ list: () => Array.from({ length: 100 }, (_, i) => voucher(100 + i)) });
    expect(await screen.findByText('Đã đủ 100 voucher đang bán.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm voucher' })).toHaveProperty('disabled', true);
  });
});

describe('voucher form', () => {
  it('POSTs the four fields, an empty number of days being null', async () => {
    const calls = setup();
    await openAdd();
    fillDraft('1.000.000', '900 000', '');
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({ method: 'POST', path: '/vouchers' });
    expect(writes(calls)[0]!.body).toEqual({
      name: 'Voucher 1 triệu',
      faceValueVnd: 1_000_000,
      salePriceVnd: 900_000,
      validDays: null,
    });
    await waitFor(() => expect(reads(calls).length).toBeGreaterThan(1));
  });

  it.each(['0', '3651', '1.5'])('blocks %j days', async (days) => {
    const calls = setup();
    await openAdd();
    fillDraft('1000000', '900000', days);
    await save();
    expect(dialog().getByText('Số ngày từ 1 đến 3650, hoặc để trống.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it.each(['0', '', '2147483648'])('blocks the price %j', async (price) => {
    const calls = setup();
    await openAdd();
    fillDraft('1000000', price, '30');
    await save();
    expect(dialog().getByRole('alert')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('warns about a sale price above the face value but still saves', async () => {
    const calls = setup();
    await openAdd();
    fillDraft('1000000', '1200000', '3650');
    expect(dialog().getByText(WARNING)).toBeTruthy();
    await save();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({ salePriceVnd: 1_200_000, validDays: 3650 });
  });

  it('PATCHes the fields with the version', async () => {
    const calls = setup({ list: () => [voucher(1)] });
    await userEvent.click((await row('Voucher 1')).getByRole('button', { name: 'Sửa' }));
    expect(value('Số ngày dùng (để trống nếu không hạn)')).toBe('90');
    fill('Giá bán (đ)', '800000');
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)[0]).toMatchObject({ method: 'PATCH', path: `/vouchers/${uid(1)}` });
    expect(writes(calls)[0]!.body).toEqual({
      name: 'Voucher 1',
      faceValueVnd: 1_000_000,
      salePriceVnd: 800_000,
      validDays: 90,
      version: 3,
    });
  });

  it('a version conflict offers a reload that brings the new version', async () => {
    let current = voucher(1);
    const calls = setup({
      list: () => [current],
      write: (c) => {
        if (c.body.version !== current.version) return problem(409, 'VERSION_CONFLICT');
        return json(current);
      },
    });
    await userEvent.click((await row('Voucher 1')).getByRole('button', { name: 'Sửa' }));
    current = voucher(1, { version: 4, name: 'Tên mới' });
    await save();
    expect(await dialog().findByText(/vừa được người khác sửa/)).toBeTruthy();
    await userEvent.click(dialog().getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(value('Tên voucher')).toBe('Tên mới'));
    await save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)[1]!.body.version).toBe(4);
  });

  it('409 VOUCHER_NAME_TAKEN keeps the dialog open', async () => {
    setup({ write: () => problem(409, 'VOUCHER_NAME_TAKEN') });
    await openAdd();
    fillDraft('1000000', '900000', '');
    await save();
    expect(await dialog().findByText('Tên voucher này đang được dùng.')).toBeTruthy();
  });
});

describe('archive and restore', () => {
  it('archives only after the confirmation, sending status and version', async () => {
    const calls = setup({ list: () => [voucher(1)] });
    await userEvent.click((await row('Voucher 1')).getByRole('button', { name: 'Lưu trữ' }));
    expect(writes(calls)).toHaveLength(0);
    await userEvent.click(dialog().getByRole('button', { name: 'Lưu trữ' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ status: 'archived', version: 3 });
  });

  it('restores with status and version', async () => {
    const calls = setup({ list: () => [voucher(1, { status: 'archived' })] });
    await screen.findByText('Chưa có voucher nào.');
    fireEvent.change(screen.getByLabelText('Trạng thái voucher'), {
      target: { value: 'archived' },
    });
    await userEvent.click((await row('Voucher 1')).getByRole('button', { name: 'Khôi phục' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ status: 'active', version: 3 });
  });

  it('a conflict on archive offers a reload', async () => {
    const calls = setup({
      list: () => [voucher(1)],
      write: () => problem(409, 'VERSION_CONFLICT'),
    });
    await userEvent.click((await row('Voucher 1')).getByRole('button', { name: 'Lưu trữ' }));
    await userEvent.click(dialog().getByRole('button', { name: 'Lưu trữ' }));
    const item = await row('Voucher 1');
    expect(await item.findByText(/vừa được người khác sửa/)).toBeTruthy();
    const before = reads(calls).length;
    await userEvent.click(item.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(reads(calls).length).toBeGreaterThan(before));
    expect(item.queryByText(/vừa được người khác sửa/)).toBeNull();
  });
});
