// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WarehousesPanel } from '../components/inventory/warehouses-panel';
import type { Me } from '../lib/auth/use-me';
import type { Warehouse } from '../lib/inventory/warehouses';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/cai-dat' }));

const ALL = { all: true, branchIds: [], own: false, assigned: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const viewOnly: Me = { ...owner, permissions: { 'inventory.view': ALL } };
const branchManager: Me = {
  ...owner,
  isOwner: false,
  permissions: {
    'inventory.manage': { all: false, branchIds: [uid(2)], own: false, assigned: false },
  },
};
const q1: Warehouse = {
  id: uid(60),
  branchId: uid(2),
  name: 'Kho Q1',
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 3,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const q3: Warehouse = { ...q1, id: uid(61), branchId: uid(3), name: 'Kho Q3', isDefault: false };
const central: Warehouse = {
  ...q1,
  id: uid(62),
  branchId: null,
  name: 'Kho tổng',
  isDefault: false,
};
const archived: Warehouse = {
  ...q1,
  id: uid(63),
  name: 'Kho cũ',
  status: 'archived',
  isDefault: false,
};
const page = (items: Warehouse[] = [q1, q3, central, archived], nextCursor: string | null = null) =>
  json({ items, nextCursor });

function setup(
  options: {
    list?: (call: Call) => Response;
    write?: (call: Call) => Response | Promise<Response>;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/inventory/warehouses' && call.method === 'GET')
      return options.list?.(call) ?? page();
    if (call.path.startsWith('/inventory/warehouses') && call.method !== 'GET')
      return options.write?.(call) ?? json(q1);
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const lists = (calls: Call[]) =>
  calls.filter((call) => call.path === '/inventory/warehouses' && call.method === 'GET');
const group = (branch: string) => within(screen.getByRole('region', { name: branch }));
async function loaded() {
  await screen.findByText('Kho Q1');
}
async function openCreate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getAllByRole('button', { name: 'Tạo kho' })[0]!);
  return within(screen.getByRole('dialog', { name: 'Tạo kho' }));
}

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory warehouses', () => {
  it('groups by branch, names the central warehouse, and labels default and archived status', async () => {
    setup();
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    expect(group('Cơ sở Q1').getByText('Kho Q1')).toBeTruthy();
    expect(group('Cơ sở Q3').getByText('Kho Q3')).toBeTruthy();
    expect(group('Kho tổng').getByRole('heading', { level: 3, name: 'Kho tổng' })).toBeTruthy();
    expect(screen.getByText('Mặc định')).toBeTruthy();
    expect(screen.getAllByText('Đã lưu trữ').length).toBeGreaterThan(1);
    expect(screen.queryByRole('button', { name: 'Đặt mặc định' })).toBeNull();
  });

  it('shows actions only for covered branches and hides central-warehouse creation from branch managers', async () => {
    const calls = setup();
    renderScreen(<WarehousesPanel me={branchManager} />);
    await loaded();
    for (const name of ['Tạo kho', 'Đổi tên Kho Q1', 'Lưu trữ Kho Q1', 'Mở lại Kho cũ'])
      expect(screen.queryByRole('button', { name })).toBeTruthy();
    for (const name of ['Đổi tên Kho Q3', 'Lưu trữ Kho Q3', 'Đổi tên Kho tổng', 'Lưu trữ Kho tổng'])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(writes(calls)).toHaveLength(0);
    const user = userEvent.setup();
    const dialog = await openCreate(user);
    const branchSelect = dialog.getByLabelText('Cơ sở') as HTMLSelectElement;
    expect([...branchSelect.options].map((option) => option.textContent)).toEqual([
      'Chọn cơ sở',
      'Cơ sở Q1',
    ]);
  });

  it('hides all write controls for view-only and offers central warehouse only to manage-all', async () => {
    setup();
    renderScreen(<WarehousesPanel me={viewOnly} />);
    await loaded();
    expect(screen.queryByRole('button', { name: 'Tạo kho' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Đổi tên Kho Q1' })).toBeNull();
    cleanup();
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    const user = userEvent.setup();
    const dialog = await openCreate(user);
    expect(
      [...(dialog.getByLabelText('Cơ sở') as HTMLSelectElement).options].map((o) => o.textContent),
    ).toEqual(['Chọn cơ sở', 'Cơ sở Q1', 'Cơ sở Q3', 'Kho tổng']);
  });

  it('filters by status and branch, and retains filters when loading another page', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor') ? page([archived]) : page([q1], 'c1'),
    });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Cơ sở' }), uid(2));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'all');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(3));
    expect(Object.fromEntries(new URLSearchParams(lists(calls)[2]!.search))).toEqual({
      limit: '50',
      status: 'all',
      branchId: uid(2),
      cursor: 'c1',
    });
  });

  it('creates with a branch, renames with expectedVersion, archives with confirmation, and restores', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    const createDialog = await openCreate(user);
    await user.selectOptions(createDialog.getByLabelText('Cơ sở'), uid(2));
    await user.type(createDialog.getByLabelText('Tên kho'), 'Kho phụ');
    await user.click(createDialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã tạo kho.');
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/warehouses',
      body: { branchId: uid(2), name: 'Kho phụ' },
    });

    await user.click(group('Cơ sở Q1').getByRole('button', { name: 'Đổi tên Kho Q1' }));
    const editDialog = within(screen.getByRole('dialog', { name: 'Đổi tên kho' }));
    expect((editDialog.getByLabelText('Cơ sở') as HTMLSelectElement).disabled).toBe(true);
    await user.clear(editDialog.getByLabelText('Tên kho'));
    await user.type(editDialog.getByLabelText('Tên kho'), 'Kho Q1 mới');
    await user.click(editDialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu tên kho.');
    expect(writes(calls)[1]).toMatchObject({
      method: 'PATCH',
      path: `/inventory/warehouses/${q1.id}`,
      body: { expectedVersion: 3, name: 'Kho Q1 mới' },
    });

    await user.click(group('Cơ sở Q1').getByRole('button', { name: 'Lưu trữ Kho Q1' }));
    expect(writes(calls)).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    await screen.findByText('Đã lưu trữ kho.');
    await user.click(group('Cơ sở Q1').getByRole('button', { name: 'Mở lại Kho cũ' }));
    await screen.findByText('Đã mở lại kho.');
    expect(
      writes(calls)
        .slice(2)
        .map(({ method, path }) => ({ method, path })),
    ).toEqual([
      { method: 'POST', path: `/inventory/warehouses/${q1.id}/archive` },
      { method: 'POST', path: `/inventory/warehouses/${archived.id}/restore` },
    ]);
  });

  it('shows WAREHOUSE_NAME_TAKEN below the name field', async () => {
    const user = userEvent.setup();
    setup({ write: () => problem(409, 'WAREHOUSE_NAME_TAKEN') });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    const dialog = await openCreate(user);
    await user.selectOptions(dialog.getByLabelText('Cơ sở'), uid(2));
    await user.type(dialog.getByLabelText('Tên kho'), 'Kho phụ');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    const name = dialog.getByLabelText('Tên kho');
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Tên kho đã được sử dụng ở cơ sở này.',
    );
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect((name as HTMLInputElement).value).toBe('Kho phụ');
  });

  it('keeps the archive confirmation open when a warehouse is not empty', async () => {
    const user = userEvent.setup();
    setup({ write: () => problem(409, 'WAREHOUSE_NOT_EMPTY') });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    await user.click(group('Cơ sở Q1').getByRole('button', { name: 'Lưu trữ Kho Q1' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    expect((await dialog.findByRole('alert')).textContent).toBe('Kho còn hàng, chưa lưu trữ được.');
  });

  it('shows an open purchase-order error in the archive confirmation', async () => {
    const user = userEvent.setup();
    setup({ write: () => problem(409, 'PURCHASE_ORDER_OPEN') });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    await user.click(group('Cơ sở Q1').getByRole('button', { name: 'Lưu trữ Kho Q1' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Còn đơn đặt hàng đang mở tham chiếu sản phẩm hoặc kho này.',
    );
  });

  it.each([
    [422, 'BRANCH_ARCHIVED', 'Cơ sở đã ngừng hoạt động.'],
    [409, 'VERSION_CONFLICT', 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này.'],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu.'],
  ] as const)('renders %s errors in Vietnamese', async (status, code, message) => {
    const user = userEvent.setup();
    setup({ write: () => problem(status, code) });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    const dialog = await openCreate(user);
    await user.selectOptions(dialog.getByLabelText('Cơ sở'), uid(2));
    await user.type(dialog.getByLabelText('Tên kho'), 'Kho phụ');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    expect((await dialog.findByRole('alert')).textContent).toContain(message);
  });

  it('shows the warehouse empty state', async () => {
    setup({ list: () => page([]) });
    renderScreen(<WarehousesPanel me={viewOnly} />);
    expect(await screen.findByText('Chưa có kho')).toBeTruthy();
  });
});
