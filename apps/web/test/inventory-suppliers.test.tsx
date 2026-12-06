// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SuppliersTab } from '../components/inventory/suppliers-tab';
import type { Me } from '../lib/auth/use-me';
import type { Supplier } from '../lib/inventory/suppliers';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/nha-cung-cap' }));

const ALL = { all: true, branchIds: [], own: false, assigned: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: {
    'inventory.view': ALL,
    'inventory.manage': ALL,
    'customer.phone.full': ALL,
  },
};
const viewOnly: Me = { ...owner, permissions: { 'inventory.view': ALL } };
const supplier: Supplier = {
  id: uid(50),
  name: 'Đối tác A',
  contactName: 'Chị Mai',
  phoneE164: '+84901234567',
  email: 'mai@example.vn',
  note: 'Giao buổi sáng',
  status: 'active',
  archivedAt: null,
  version: 7,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const archived: Supplier = { ...supplier, id: uid(51), name: 'Đối tác cũ', status: 'archived' };
const page = (items: Supplier[] = [supplier, archived], nextCursor: string | null = null) =>
  json({ items, nextCursor });

function setup(
  options: {
    me?: Me;
    list?: (call: Call) => Response;
    write?: (call: Call) => Response | Promise<Response>;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/suppliers' && call.method === 'GET')
      return options.list?.(call) ?? page();
    if (call.path.startsWith('/inventory/suppliers') && call.method !== 'GET')
      return options.write?.(call) ?? json(supplier);
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const lists = (calls: Call[]) =>
  calls.filter((call) => call.path === '/inventory/suppliers' && call.method === 'GET');
const table = () => within(screen.getByRole('table', { name: 'Danh sách nhà cung cấp' }));
async function loaded() {
  await screen.findByRole('table', { name: 'Danh sách nhà cung cấp' });
}
async function openCreate(user: ReturnType<typeof userEvent.setup>) {
  await loaded();
  await user.click(screen.getAllByRole('button', { name: 'Thêm nhà cung cấp' })[0]!);
  const dialog = within(screen.getByRole('dialog', { name: 'Thêm nhà cung cấp' }));
  await user.type(dialog.getByLabelText('Tên nhà cung cấp'), 'Đối tác mới');
  return dialog;
}

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory suppliers', () => {
  it('shows a view-only reader exactly the four reader tabs and no write actions', async () => {
    setup({ me: viewOnly });
    renderScreen(<SuppliersTab me={viewOnly} />);
    await loaded();
    const nav = screen.getByRole('navigation', { name: 'Điều hướng Sản phẩm & kho' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/kho/san-pham', '/kho/ton', '/kho/phieu', '/kho/canh-bao']);
    expect(within(nav).getByRole('link', { name: 'Cảnh báo' }).getAttribute('href')).toBe(
      '/kho/canh-bao',
    );
    expect(within(nav).queryByRole('link', { name: 'Nhà cung cấp' })).toBeNull();
    expect(within(nav).queryByRole('link', { name: 'Cài đặt kho' })).toBeNull();
    expect(screen.queryByText(supplier.phoneE164!)).toBeNull();
    expect(screen.getAllByText('+84••••••567').length).toBeGreaterThan(0);
    for (const name of [
      'Thêm nhà cung cấp',
      'Sửa Đối tác A',
      'Lưu trữ Đối tác A',
      'Mở lại Đối tác cũ',
    ])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('applies search and status filters, then retains filters across the next cursor', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor') ? page([archived]) : page([supplier], 'c1'),
    });
    renderScreen(<SuppliersTab me={owner} />);
    await loaded();
    expect(new URLSearchParams(lists(calls)[0]!.search).get('status')).toBe('active');
    await user.type(screen.getByRole('searchbox', { name: 'Tên hoặc thông tin liên hệ' }), ' mai ');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'all');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(3));
    expect(Object.fromEntries(new URLSearchParams(lists(calls)[2]!.search))).toEqual({
      limit: '50',
      status: 'all',
      q: 'mai',
      cursor: 'c1',
    });
    expect(table().getByText('Đối tác cũ')).toBeTruthy();
  });

  it('creates without blank optional fields and edits with expectedVersion and null clears', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<SuppliersTab me={owner} />);
    const createDialog = await openCreate(user);
    await user.click(createDialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã thêm nhà cung cấp.');
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/suppliers',
      body: { name: 'Đối tác mới' },
    });
    expect(writes(calls)[0]!.body).not.toHaveProperty('phoneE164');

    await user.click(table().getByRole('button', { name: 'Sửa Đối tác A' }));
    const editDialog = within(screen.getByRole('dialog', { name: 'Sửa nhà cung cấp' }));
    await user.clear(editDialog.getByLabelText('Email'));
    await user.clear(editDialog.getByLabelText('Số điện thoại E.164'));
    await user.click(editDialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu nhà cung cấp.');
    expect(writes(calls)[1]).toMatchObject({
      method: 'PATCH',
      path: `/inventory/suppliers/${supplier.id}`,
      body: { expectedVersion: 7, email: null, phoneE164: null },
    });
  });

  it('confirms archive and restores an archived supplier', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<SuppliersTab me={owner} />);
    await loaded();
    await user.click(table().getByRole('button', { name: 'Lưu trữ Đối tác A' }));
    expect(writes(calls)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    await screen.findByText('Đã lưu trữ nhà cung cấp.');
    await user.click(table().getByRole('button', { name: 'Mở lại Đối tác cũ' }));
    await screen.findByText('Đã mở lại nhà cung cấp.');
    expect(writes(calls).map(({ method, path }) => ({ method, path }))).toEqual([
      { method: 'POST', path: `/inventory/suppliers/${supplier.id}/archive` },
      { method: 'POST', path: `/inventory/suppliers/${archived.id}/restore` },
    ]);
  });

  it.each([
    [409, 'VERSION_CONFLICT', 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này.'],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu.'],
  ] as const)(
    'shows %s errors in Vietnamese and preserves the form',
    async (status, code, text) => {
      const user = userEvent.setup();
      setup({ write: () => problem(status, code) });
      renderScreen(<SuppliersTab me={owner} />);
      const dialog = await openCreate(user);
      await user.click(dialog.getByRole('button', { name: 'Lưu' }));
      expect((await dialog.findByRole('alert')).textContent).toContain(text);
      expect((dialog.getByLabelText('Tên nhà cung cấp') as HTMLInputElement).value).toBe(
        'Đối tác mới',
      );
    },
  );

  it('shows the empty-state label', async () => {
    setup({ list: () => page([]) });
    renderScreen(<SuppliersTab me={viewOnly} />);
    expect(await screen.findByText('Chưa có nhà cung cấp')).toBeTruthy();
  });
});
