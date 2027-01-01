// @vitest-environment jsdom
// S1-20b: the permission matrix of a custom role.
import { PERMISSION_CATALOGUE, PERMISSIONS } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RoleDetail } from '../components/roles/role-detail';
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

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(32);
const role = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Lễ tân',
  systemKey: null,
  isSystem: false,
  basedOnRoleId: null,
  version: 3,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  grants: [{ permission: 'chat.view', scope: 'assigned' }],
  ...over,
});
// A manager of one branch: role.manage at branch scope, and chat.view / customer.view at branch.
const branchScope = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const managerRoleMe = {
  user: { id: uid(4), fullName: 'Quản Lý', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: {
    'role.manage': branchScope,
    'chat.view': branchScope,
    'customer.view': branchScope,
  },
};

function setup(me: unknown, extra?: (c: Call) => Response | undefined, current = role()) {
  return mockApi((c) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === '/me') return json(me);
    if (c.path === `/roles/${ID}` && c.method === 'GET') return json(current);
    return undefined;
  });
}
const radio = (name: string) => screen.findByRole('radio', { name }) as Promise<HTMLInputElement>;

// The matrix renders ~130 radios; on a busy CI machine a test can pass 5 s.
describe('role editor', { timeout: 30_000 }, () => {
  it('shows the current choice per permission and lets an owner pick any scope', async () => {
    setup(ownerMe);
    renderScreen(<RoleDetail id={ID} />);
    expect((await radio('Xem hội thoại: Được chỉ định')).checked).toBe(true);
    expect((await radio('Xem hội thoại: Toàn chuỗi')).disabled).toBe(false);
    expect((await radio('Gửi tin: Không')).checked).toBe(true);
    expect((await radio('Nghe và gọi thoại: Cơ sở')).disabled).toBe(false);
    expect((await radio('Nghe và gọi thoại: Toàn chuỗi')).disabled).toBe(false);
    expect((await radio('Cài đặt App khách hàng: Cơ sở')).disabled).toBe(false);
    expect((await radio('Quản lý gói liệu trình: Được chỉ định')).disabled).toBe(false);
    expect((await radio('Cấp mã app khách tại quầy: Được chỉ định')).disabled).toBe(false);
  });

  it('disables "Toàn chuỗi" and permissions the manager lacks, but keeps what they can grant', async () => {
    setup(managerRoleMe);
    renderScreen(<RoleDetail id={ID} />);
    expect((await radio('Xem hội thoại: Toàn chuỗi')).disabled).toBe(true);
    expect((await radio('Xem hội thoại: Cơ sở')).disabled).toBe(false);
    expect((await radio('Xem khách: Toàn chuỗi')).disabled).toBe(true);
    expect((await radio('Gửi tin: Cơ sở')).disabled).toBe(true);
    expect((await radio('Quản lý gói liệu trình: Cơ sở')).disabled).toBe(true);
    // "Không" is always a choice.
    expect((await radio('Gửi tin: Không')).disabled).toBe(false);
  });

  it('shows inventory permissions to the owner and keeps channel.connect owner-only', async () => {
    setup(ownerMe);
    renderScreen(<RoleDetail id={ID} />);
    await radio('Xem kho: Cơ sở');
    await radio('Xuất kho: Được chỉ định');
    await radio('Quản lý kho: Cơ sở');
    await radio('Tạo / hủy đơn dịch vụ: Cơ sở');
    await radio('Ghi thu / đảo thu: Cơ sở');
    expect((await radio('Quản lý kho: Toàn chuỗi')).disabled).toBe(false);
    expect(screen.queryByText(/Phase 2/)).toBeNull();
    expect(screen.queryByRole('radio', { name: /Kết nối Zalo/ })).toBeNull();
    expect(screen.queryByRole('radio', { name: /Xem mã app khách/ })).toBeNull();
    const badge = 'Chỉ vai trò hệ thống — không cấp được cho vai trò tùy chỉnh';
    const systemOnly = PERMISSIONS.filter((name) => PERMISSION_CATALOGUE[name].systemOnly);
    for (const permission of systemOnly) {
      // The code is also shown by the granted-permissions view: pick the matrix row header.
      const cell = screen.getAllByText(permission).find((el) => el.closest('th[scope="row"]'));
      expect(cell, permission).toBeDefined();
      const row = (cell as HTMLElement).closest('tr');
      expect(row, permission).not.toBeNull();
      expect(within(row as HTMLElement).getAllByText(badge)).toHaveLength(1);
    }
    expect(screen.getAllByText(badge)).toHaveLength(systemOnly.length);
  });

  it('does not let a manager choose an inventory.manage scope they do not hold', async () => {
    setup(managerRoleMe);
    renderScreen(<RoleDetail id={ID} />);
    expect((await radio('Quản lý kho: Cơ sở')).disabled).toBe(true);
    expect((await radio('Quản lý kho: Không')).disabled).toBe(false);
  });

  it('needs a second confirmation before a sensitive permission is granted', async () => {
    const calls = setup(ownerMe, (c) =>
      c.method === 'PATCH' ? json(role({ version: 4 })) : undefined,
    );
    renderScreen(<RoleDetail id={ID} />);
    await userEvent.click(await radio('Xuất danh sách khách: Cơ sở'));
    const dialog = await screen.findByRole('dialog', { name: 'Cấp quyền nhạy cảm?' });
    expect((await radio('Xuất danh sách khách: Cơ sở')).checked).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect((await radio('Xuất danh sách khách: Cơ sở')).checked).toBe(false);
    await userEvent.click(await radio('Xuất danh sách khách: Cơ sở'));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cấp quyền' }),
    );
    expect((await radio('Xuất danh sách khách: Cơ sở')).checked).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        version: 3,
        name: 'Lễ tân',
        grants: [
          { permission: 'chat.view', scope: 'assigned' },
          { permission: 'customer.export', scope: 'branch' },
        ],
      }),
    );
  });

  it('turning a permission off needs no confirmation, and save is inert until something changes', async () => {
    const calls = setup(ownerMe);
    renderScreen(<RoleDetail id={ID} />);
    const save = await screen.findByRole('button', { name: 'Lưu' });
    await userEvent.click(save);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    await userEvent.click(await radio('Xem hội thoại: Không'));
    expect((await radio('Xem hội thoại: Không')).checked).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    [403, 'ROLE_ESCALATION', 'không thể cấp quyền hay phạm vi lớn hơn'],
    [409, 'ROLE_NAME_TAKEN', 'trùng tên'],
    [409, 'VERSION_CONFLICT', 'vừa được người khác sửa'],
  ])('keeps the selection when the server answers %s %s', async (status, code, text) => {
    setup(ownerMe, (c) => (c.method === 'PATCH' ? problem(status, code) : undefined));
    renderScreen(<RoleDetail id={ID} />);
    await userEvent.click(await radio('Xem hội thoại: Cơ sở'));
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect((await screen.findByText(new RegExp(text))).textContent).toContain('!');
    expect((await radio('Xem hội thoại: Cơ sở')).checked).toBe(true);
    if (code === 'VERSION_CONFLICT')
      expect(screen.getByRole('button', { name: 'Tải lại bản mới' })).toBeTruthy();
  });

  it('asks for a name, and renames together with the grants', async () => {
    const calls = setup(ownerMe, (c) =>
      c.method === 'PATCH' ? json(role({ name: 'Lễ tân mới', version: 4 })) : undefined,
    );
    renderScreen(<RoleDetail id={ID} />);
    const name = await screen.findByLabelText('Tên vai trò');
    await userEvent.clear(name);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect((await screen.findByText(/Nhập tên vai trò/)).textContent).toBeTruthy();
    await userEvent.type(name, 'Lễ tân mới');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({
        name: 'Lễ tân mới',
        version: 3,
      }),
    );
  });

  it('system roles have no editor', async () => {
    setup(ownerMe, undefined, role({ isSystem: true, systemKey: 'sale', name: 'Sale' }));
    renderScreen(<RoleDetail id={ID} />);
    await screen.findByText(/Vai trò hệ thống: chỉ xem/);
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('refreshes every role query after a save (the staff role picker too) with the shared prefix', async () => {
    setup(ownerMe, (c) => (c.method === 'PATCH' ? json(role({ version: 4 })) : undefined));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<RoleDetail id={ID} />, client);
    await userEvent.click(await radio('Xem hội thoại: Cơ sở'));
    // After mount: signing in clears the cache, so a key seeded earlier would be gone.
    client.setQueryData(['roles', 'list'], { items: [], nextCursor: null });
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(client.getQueryState(['roles', 'list'])?.isInvalidated).toBe(true));
  });

  it('does not count surrounding spaces in the name as an edit (the name is sent trimmed)', async () => {
    const calls = setup(ownerMe);
    renderScreen(<RoleDetail id={ID} />);
    await userEvent.type(await screen.findByLabelText('Tên vai trò'), '  ');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});
