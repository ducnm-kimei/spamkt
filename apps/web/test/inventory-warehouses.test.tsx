// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../app/(main)/(app)/kho/cai-dat/page';
import { WarehousesPanel } from '../components/inventory/warehouses-panel';
import { useAuthSession } from '../lib/auth/auth-provider';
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
    me?: () => Me;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me?.() ?? owner);
    if (call.path === '/inventory/settings')
      return json({
        autoDeductEnabled: false,
        autoDeductEnabledAt: null,
        expiryAlertDays: 30,
        requireSecondApprover: false,
        version: 0,
      });
    if (call.path === '/inventory/min-levels') return json({ items: [], nextCursor: null });
    if (call.path === '/inventory/alerts')
      return json({
        items: [],
        nextCursor: null,
        counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
      });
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

const secondary: Warehouse = {
  ...q1,
  id: uid(64),
  name: 'Kho phụ Q1',
  isDefault: false,
  version: 7,
};
const EmbeddedPanel: ComponentType<{ me: Me; embedded?: boolean }> = WarehousesPanel;
const warehouseItem = (name: string) => {
  const item = screen.getByRole('heading', { level: 3, name }).closest('li');
  if (!item) throw new Error(`Missing warehouse item: ${name}`);
  return within(item);
};
const defaultAction = (name = secondary.name) =>
  screen.getByRole('button', { name: `Đặt mặc định ${name}` });

describe('warehouse default configuration', () => {
  it.each([false, true])(
    'preserves standalone controls while forwarding embedded=%s',
    async (embedded) => {
      setup();
      renderScreen(<EmbeddedPanel me={owner} embedded={embedded} />);
      await loaded();
      expect(screen.queryAllByRole('main')).toHaveLength(embedded ? 0 : 1);
      expect(screen.queryAllByRole('heading', { level: 1 })).toHaveLength(embedded ? 0 : 1);
      expect(screen.getByRole('combobox', { name: 'Cơ sở' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Đổi tên Kho Q1' })).toBeTruthy();
    },
  );

  it.each([
    ['manage all', owner, true, true],
    ['covered branch', branchManager, true, false],
    ['reader', viewOnly, false, false],
    [
      'custom branch',
      {
        ...branchManager,
        memberships: [
          { branch: null, role: { id: uid(32), name: 'Kho tùy chỉnh', systemKey: null } },
        ],
      },
      true,
      false,
    ],
  ] satisfies [string, Me, boolean, boolean][])(
    'names default actions by warehouse for %s and excludes ineligible targets',
    async (_name, me, q1Allowed, q3Allowed) => {
      setup({ list: () => page([q1, secondary, q3, central, archived]) });
      renderScreen(<WarehousesPanel me={me} />);
      await loaded();
      expect(
        Boolean(screen.queryByRole('button', { name: `Đặt mặc định ${secondary.name}` })),
      ).toBe(q1Allowed);
      expect(Boolean(screen.queryByRole('button', { name: `Đặt mặc định ${q3.name}` }))).toBe(
        q3Allowed,
      );
      for (const item of [q1, central, archived])
        expect(screen.queryByRole('button', { name: `Đặt mặc định ${item.name}` })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Đặt mặc định' })).toBeNull();
    },
  );

  it('POSTs only expectedVersion, locks pending actions, and refetches all loaded pages before moving the default badge', async () => {
    let saved = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? page([{ ...secondary, isDefault: saved, version: saved ? 8 : 7 }])
          : page([{ ...q1, isDefault: !saved }], 'warehouse-2'),
      write: async () => {
        await pending;
        saved = true;
        return json({ ...secondary, isDefault: true, version: 8 });
      },
    });
    const user = userEvent.setup();
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Xem thêm' }));
    const action = await screen.findByRole('button', { name: `Đặt mặc định ${secondary.name}` });
    fireEvent.click(action);
    fireEvent.click(action);
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual({
      method: 'POST',
      path: `/inventory/warehouses/${secondary.id}/default`,
      search: '',
      body: { expectedVersion: 7 },
    });
    expect(warehouseItem(q1.name).getByText('Mặc định của cơ sở')).toBeTruthy();
    expect(warehouseItem(secondary.name).queryByText('Mặc định của cơ sở')).toBeNull();
    expect(
      (action as HTMLButtonElement).disabled || action.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    await act(async () => release());
    await waitFor(() =>
      expect(warehouseItem(secondary.name).getByText('Mặc định của cơ sở')).toBeTruthy(),
    );
    expect(warehouseItem(q1.name).queryByText('Mặc định của cơ sở')).toBeNull();
    expect(screen.getAllByText('Mặc định của cơ sở')).toHaveLength(1);
    expect(
      lists(calls).filter(
        (call) => new URLSearchParams(call.search).get('cursor') === 'warehouse-2',
      ).length,
    ).toBeGreaterThan(1);
    expect(
      lists(calls).filter((call) => !new URLSearchParams(call.search).has('cursor')).length,
    ).toBeGreaterThan(1);
    expect(writes(calls)).toHaveLength(1);
  });

  it.each([
    [409, 'VERSION_CONFLICT'],
    [503, 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'retains server default badges on %s and never retries the write during refetch',
    async (status, code) => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
      });
      const calls = setup({
        list: () => page([q1, secondary]),
        write: () => problem(status, code),
      });
      renderScreen(<WarehousesPanel me={owner} />, client);
      await loaded();
      await userEvent.click(defaultAction());
      expect((await screen.findByRole('alert')).textContent).toContain(
        status === 409 ? 'Dữ liệu vừa thay đổi ở nơi khác.' : 'Đã xảy ra lỗi.',
      );
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['inventory'] });
      });
      expect(warehouseItem(q1.name).getByText('Mặc định của cơ sở')).toBeTruthy();
      expect(warehouseItem(secondary.name).queryByText('Mặc định của cơ sở')).toBeNull();
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it('sets a covered branch default on the settings page while tenant configuration is read-only', async () => {
    const me: Me = {
      ...branchManager,
      permissions: { ...branchManager.permissions, 'inventory.view': ALL },
    };
    const calls = setup({
      me: () => me,
      list: () => page([q1, secondary]),
      write: () => json({ ...secondary, isDefault: true, version: 8 }),
    });
    renderScreen(<SettingsPage />);
    await loaded();
    expect(screen.queryByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i })).toBeNull();
    await userEvent.click(defaultAction());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ expectedVersion: 7 });
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it.each([403, 404])(
    'handles a current default %s with safe text and refetches Me plus availability on 403',
    async (status) => {
      const calls = setup({
        list: () => page([q1, secondary]),
        write: () => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
      });
      renderScreen(<SettingsPage />);
      await loaded();
      const beforeMe = calls.filter((call) => call.path === '/me').length;
      const availability = () =>
        calls.filter(
          (call) =>
            call.path === '/inventory/warehouses' &&
            new URLSearchParams(call.search).get('limit') === '1',
        ).length;
      const beforeGate = availability();
      await userEvent.click(defaultAction());
      expect((await screen.findByRole('alert')).textContent).toContain(
        status === 403 ? 'Bạn không có quyền thực hiện thao tác này.' : 'Không tìm thấy dữ liệu.',
      );
      if (status === 403) {
        await waitFor(() =>
          expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(beforeMe),
        );
        await waitFor(() => expect(availability()).toBeGreaterThan(beforeGate));
      }
      expect(warehouseItem(q1.name).getByText('Mặc định của cơ sở')).toBeTruthy();
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it.each(['success', 'error', '403'] as const)(
    'ignores a late old-identity default %s without moving current badges or refreshing current access',
    async (result) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      function Switch() {
        const session = useAuthSession();
        return <button onClick={() => session.establish('next-default-session')}>Đổi phiên</button>;
      }
      const calls = setup({
        list: () => page([q1, secondary]),
        write: async () => {
          await pending;
          return result === 'success'
            ? json({ ...secondary, isDefault: true, version: 99 })
            : problem(
                result === '403' ? 403 : 503,
                result === '403' ? 'PERMISSION_DENIED' : 'SERVICE_UNAVAILABLE',
              );
        },
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderScreen(
        <>
          <Switch />
          <SettingsPage />
        </>,
        client,
      );
      await loaded();
      await userEvent.click(defaultAction());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      await userEvent.click(screen.getByRole('button', { name: 'Đổi phiên' }));
      await screen.findByRole('button', { name: `Đặt mặc định ${secondary.name}` });
      const beforeMe = calls.filter((call) => call.path === '/me').length;
      await act(async () => release());
      expect(warehouseItem(q1.name).getByText('Mặc định của cơ sở')).toBeTruthy();
      expect(warehouseItem(secondary.name).queryByText('Mặc định của cơ sở')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(/Đã.*mặc định/i)).toBeNull();
      expect(calls.filter((call) => call.path === '/me')).toHaveLength(beforeMe);
      expect(JSON.stringify(client.getQueriesData({ queryKey: ['inventory'] }))).not.toContain(
        '"version":99',
      );
      expect(writes(calls)).toHaveLength(1);
    },
  );
});

describe('inventory warehouses', () => {
  it('groups by branch, names the central warehouse, and labels default and archived status', async () => {
    setup();
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    expect(group('Cơ sở Q1').getByText('Kho Q1')).toBeTruthy();
    expect(group('Cơ sở Q3').getByText('Kho Q3')).toBeTruthy();
    expect(group('Kho tổng').getByRole('heading', { level: 3, name: 'Kho tổng' })).toBeTruthy();
    expect(screen.getByText('Mặc định của cơ sở')).toBeTruthy();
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

  it('applies branch and status filters immediately, and retains filters when loading another page', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor') ? page([archived]) : page([q1], 'c1'),
    });
    renderScreen(<WarehousesPanel me={owner} />);
    await loaded();
    const initial = lists(calls).length;
    await user.selectOptions(screen.getByRole('combobox', { name: 'Cơ sở' }), uid(2));
    await waitFor(() => expect(lists(calls)).toHaveLength(initial + 1));
    expect(Object.fromEntries(new URLSearchParams(lists(calls).at(-1)!.search))).toEqual({
      limit: '50',
      status: 'active',
      branchId: uid(2),
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'all');
    await waitFor(() => expect(lists(calls)).toHaveLength(initial + 2));
    expect(Object.fromEntries(new URLSearchParams(lists(calls).at(-1)!.search))).toEqual({
      limit: '50',
      status: 'all',
      branchId: uid(2),
    });
    expect(screen.queryByRole('button', { name: 'Áp dụng' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(initial + 3));
    expect(Object.fromEntries(new URLSearchParams(lists(calls).at(-1)!.search))).toEqual({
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
