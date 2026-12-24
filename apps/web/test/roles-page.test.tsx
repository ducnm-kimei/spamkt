// @vitest-environment jsdom
// S1-20a: role list (create, clone, delete) and the read-only role view.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import vi_ from '../messages/vi.json';
import { RoleDetail } from '../components/roles/role-detail';
import { RolesPage } from '../components/roles/roles-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  push.mockClear();
  vi.unstubAllGlobals();
});

const summary = (n: number, name: string, systemKey: string | null = null) => ({
  id: uid(30 + n),
  name,
  systemKey,
  isSystem: systemKey !== null,
  basedOnRoleId: null,
  version: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
});
const list = {
  items: [
    summary(0, 'Chủ sở hữu', 'owner'),
    summary(1, 'Quản lý', 'manager'),
    summary(2, 'Lễ tân'),
  ],
  nextCursor: null,
};

function routes(me: unknown, extra?: (c: Call) => Response | undefined) {
  return (c: Call) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === '/me') return json(me);
    if (c.path === '/roles' && c.method === 'GET') return json(list);
    return undefined;
  };
}

describe('role list', () => {
  it('offers view only for the owner role, view and clone for system roles, edit/clone/delete for custom', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<RolesPage />);
    await screen.findByRole('list', { name: 'Danh sách vai trò' });
    expect(screen.getAllByRole('link', { name: 'Xem Chủ sở hữu' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nhân bản Chủ sở hữu' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Nhân bản Quản lý' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Xóa Quản lý' })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Sửa Lễ tân' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Xóa Lễ tân' }).length).toBeGreaterThan(0);
  });

  it('shows the forbidden page without role.manage and never lists roles', async () => {
    const calls = mockApi(routes(managerMe));
    renderScreen(<RolesPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/roles')).toBe(false);
  });

  it('clones a role by name and opens it; the grants are copied by the server', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.method === 'POST' ? json({ ...summary(3, 'Lễ tân 2'), grants: [] }, 201) : undefined,
      ),
    );
    renderScreen(<RolesPage />);
    await userEvent.click((await screen.findAllByRole('button', { name: 'Nhân bản Quản lý' }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Nhân bản Quản lý' });
    const name = within(dialog).getByLabelText('Tên vai trò');
    await userEvent.clear(name);
    await userEvent.type(name, 'Quản lý ca tối');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo vai trò' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/vai-tro/${uid(33)}`));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'Quản lý ca tối',
      basedOnRoleId: uid(31),
    });
  });

  it('prefills the clone name from the i18n copyName message', async () => {
    expect(vi_.roles.dialog.copyName).toBe('{name} (bản sao)');
    mockApi(routes(ownerMe));
    renderScreen(<RolesPage />);
    await userEvent.click((await screen.findAllByRole('button', { name: 'Nhân bản Quản lý' }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Nhân bản Quản lý' });
    expect((within(dialog).getByLabelText('Tên vai trò') as HTMLInputElement).value).toBe(
      'Quản lý (bản sao)',
    );
  });

  it('keeps ICU-looking characters in a cloned role name literal', async () => {
    mockApi(
      routes(ownerMe, (c) =>
        c.path === '/roles' && c.method === 'GET'
          ? json({
              items: [summary(0, 'Chủ sở hữu', 'owner'), summary(4, 'Lễ tân {A}')],
              nextCursor: null,
            })
          : undefined,
      ),
    );
    renderScreen(<RolesPage />);
    await userEvent.click(
      (await screen.findAllByRole('button', { name: 'Nhân bản Lễ tân {A}' }))[0]!,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Nhân bản Lễ tân {A}' });
    expect((within(dialog).getByLabelText('Tên vai trò') as HTMLInputElement).value).toBe(
      'Lễ tân {A} (bản sao)',
    );
  });

  it('leaves the name empty when creating a blank role', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<RolesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tạo vai trò tùy chỉnh' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tạo vai trò' });
    expect((within(dialog).getByLabelText('Tên vai trò') as HTMLInputElement).value).toBe('');
  });

  it('creates an empty role, never offering the owner role as a base, and reports a taken name', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) => (c.method === 'POST' ? problem(409, 'ROLE_NAME_TAKEN') : undefined)),
    );
    renderScreen(<RolesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tạo vai trò tùy chỉnh' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tạo vai trò' });
    expect(within(dialog).queryByRole('option', { name: 'Chủ sở hữu' })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo vai trò' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Nhập tên vai trò');
    await userEvent.type(within(dialog).getByLabelText('Tên vai trò'), 'Lễ tân');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo vai trò' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('trùng tên');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'Lễ tân', grants: [] });
    expect(push).not.toHaveBeenCalled();
  });

  it('deletes only after confirmation and explains a role still in use', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) => (c.method === 'DELETE' ? problem(409, 'ROLE_IN_USE') : undefined)),
    );
    renderScreen(<RolesPage />);
    await userEvent.click((await screen.findAllByRole('button', { name: 'Xóa Lễ tân' }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Xóa vai trò?' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xóa vai trò' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('đang được gán');
  });
});

describe('role view', { timeout: 30_000 }, () => {
  const role = {
    ...summary(1, 'Quản lý', 'manager'),
    grants: [
      { permission: 'chat.view', scope: 'branch' },
      { permission: 'customer.phone.full', scope: 'assigned' },
    ],
  };
  it('lists every catalogue permission with the granted scope, system roles read-only', async () => {
    mockApi((c) =>
      c.path === '/me' ? json(ownerMe) : c.path.startsWith('/roles/') ? json(role) : undefined,
    );
    renderScreen(<RoleDetail id={role.id} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Quản lý' })).toBeTruthy();
    expect(screen.getByText(/Vai trò hệ thống: chỉ xem/)).toBeTruthy();
    const chat = screen.getByRole('region', { name: 'Hộp chat' });
    expect(within(chat).getByText('Xem hội thoại').nextElementSibling?.textContent).toBe('Cơ sở');
    expect(
      within(chat).getByText('Xem hàng chờ chưa phân công').nextElementSibling?.textContent,
    ).toBe('Không');
    const customer = screen.getByRole('region', { name: 'Khách hàng' });
    expect(within(customer).getByText('Xem SĐT đầy đủ').textContent).toContain('Nhạy cảm');
    const channel = screen.getByRole('region', { name: 'Kênh Zalo' });
    for (const label of ['Kết nối Zalo', 'Xem sức khỏe kết nối Zalo']) {
      expect(within(channel).getByText(label).nextElementSibling?.textContent).toBe('Không');
    }
  });

  it('shows not-found and forbidden states', async () => {
    mockApi((c) => (c.path === '/me' ? json(ownerMe) : problem(404, 'NOT_FOUND')));
    renderScreen(<RoleDetail id={role.id} />);
    expect(await screen.findByRole('heading', { name: 'Không tìm thấy trang' })).toBeTruthy();
    cleanup();
    const calls = mockApi((c) => (c.path === '/me' ? json(managerMe) : undefined));
    renderScreen(<RoleDetail id={role.id} />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path.startsWith('/roles'))).toBe(false);
  });
});
