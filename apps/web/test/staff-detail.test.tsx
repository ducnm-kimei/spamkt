// @vitest-environment jsdom
// S1-19b: staff detail for an owner and for a manager with fewer rights.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { StaffDetail } from '../components/staff/staff-detail';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  roleOf,
  uid,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(50);
const member = (over: Record<string, unknown> = {}) => ({
  id: ID,
  fullName: 'Nguyễn Thị Lan',
  phone: '09xx xxx 678',
  email: 'lan@spa.vn',
  status: 'active',
  lastLoginAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  memberships: [
    { branch: { id: uid(2), name: 'Cơ sở Q1' }, role: roleOf(31, 'Quản lý', 'manager') },
  ],
  hasHiddenMemberships: false,
  ...over,
});
const sess = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(60 + n),
  deviceLabel: `Máy ${n}`,
  createdAt: '2026-10-30T01:00:00.000Z',
  lastSeenAt: '2026-10-31T02:30:00.000Z',
  idleExpiresAt: '2026-11-30T00:00:00.000Z',
  expiresAt: '2026-12-30T00:00:00.000Z',
  isCurrent: false,
  ...over,
});
const roles = {
  items: [
    roleOf(30, 'Chủ sở hữu', 'owner'),
    roleOf(31, 'Quản lý', 'manager'),
    roleOf(32, 'Sale', 'sale'),
  ],
  nextCursor: null,
};

function routes(
  me: unknown,
  staff: () => unknown | Response,
  extra?: (c: Call) => Response | undefined,
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/roles') return json(roles);
    if (c.path === `/users/${ID}` && c.method === 'GET') {
      const s = staff();
      return s instanceof Response ? s : json(s);
    }
    if (c.path === `/users/${ID}/sessions` && c.method === 'GET')
      return json({ items: [sess(1), sess(2, { isCurrent: true })], nextCursor: null });
    return extra?.(c);
  };
}
const open = () => renderScreen(<StaffDetail id={ID} />);

describe('staff detail', () => {
  it('shows info, role per branch and devices', async () => {
    mockApi(routes(ownerMe, () => member()));
    open();
    expect(await screen.findByRole('heading', { level: 1, name: /Nguyễn Thị Lan/ })).toBeTruthy();
    expect(screen.getByText('09xx xxx 678')).toBeTruthy();
    expect(
      (screen.getByRole('combobox', { name: 'Vai trò Cơ sở Q1' }) as HTMLSelectElement).value,
    ).toBe(uid(31));
    expect(await screen.findByText('Máy 1')).toBeTruthy();
    expect(screen.getByText('Thiết bị này')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Đăng xuất thiết bị / })).toHaveLength(1);
  });

  it('shows the forbidden page without user.manage and a not-found page for an unknown id', async () => {
    const calls = mockApi(routes({ ...managerMe, permissions: {} }, () => member()));
    open();
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path.startsWith('/users'))).toBe(false);
    cleanup();
    mockApi(routes(ownerMe, () => problem(404, 'NOT_FOUND')));
    open();
    expect(await screen.findByRole('heading', { name: 'Không tìm thấy trang' })).toBeTruthy();
  });

  it('locks only after a confirmation that names the device count', async () => {
    const calls = mockApi(routes(ownerMe, () => member()));
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Khóa tài khoản' }));
    const dialog = await screen.findByRole('dialog', { name: 'Khóa tài khoản?' });
    expect(within(dialog).getByText(/đăng xuất khỏi 2 thiết bị/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/disable'))).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Khóa tài khoản' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === `/users/${ID}/disable` && c.method === 'POST')).toBe(
        true,
      ),
    );
  });

  it('keeps the lock dialog open and explains a refusal (last owner)', async () => {
    mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.path.endsWith('/disable') ? problem(409, 'LAST_OWNER') : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Khóa tài khoản' }));
    const dialog = await screen.findByRole('dialog', { name: 'Khóa tài khoản?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Khóa tài khoản' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'ít nhất một chủ sở hữu',
    );
  });

  it('hides lock and links for yourself, and lock when some roles are outside your scope', async () => {
    mockApi(routes(ownerMe, () => member({ id: ID }), undefined));
    const own = { ...ownerMe, user: { ...ownerMe.user, id: ID } };
    cleanup();
    mockApi(routes(own, () => member()));
    open();
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: 'Khóa tài khoản' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tạo link đặt lại mật khẩu' })).toBeNull();
    cleanup();
    mockApi(routes(managerMe, () => member({ hasHiddenMemberships: true })));
    open();
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: 'Khóa tài khoản' })).toBeNull();
    expect(screen.getByText(/ở cơ sở khác/)).toBeTruthy();
  });

  it('issues a reset link for an active member and an activation link for an invited one, once', async () => {
    const link = {
      link: 'https://hoamai.spa.vn/dat-lai-mat-khau#tok',
      expiresAt: '2026-11-04T00:00:00Z',
    };
    const calls = mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.method === 'POST' ? json(link) : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Tạo link đặt lại mật khẩu' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link một lần' });
    expect(within(dialog).getByDisplayValue(link.link)).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.path).toBe(`/users/${ID}/password-reset-link`);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
    await waitFor(() => expect(screen.queryByDisplayValue(link.link)).toBeNull());
    cleanup();
    const again = mockApi(
      routes(
        ownerMe,
        () => member({ status: 'invited' }),
        (c) => (c.method === 'POST' ? json(link) : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Tạo link kích hoạt' }));
    await screen.findByRole('dialog', { name: 'Link một lần' });
    expect(again.find((c) => c.method === 'POST')?.path).toBe(`/users/${ID}/activation-link`);
  });

  it('unlocks a disabled account', async () => {
    const calls = mockApi(routes(ownerMe, () => member({ status: 'disabled' })));
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Mở khóa tài khoản' }));
    await waitFor(() => expect(calls.some((c) => c.path === `/users/${ID}/enable`)).toBe(true));
  });

  it('saves a changed role and keeps the edit when the server refuses', async () => {
    const calls = mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.method === 'PUT' ? problem(403, 'ROLE_ESCALATION') : undefined),
      ),
    );
    open();
    const select = (await screen.findByRole('combobox', {
      name: 'Vai trò Cơ sở Q1',
    })) as HTMLSelectElement;
    await userEvent.selectOptions(select, uid(32));
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect((await screen.findByRole('alert')).textContent).toContain('không thể cấp vai trò');
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      assignments: [{ branchId: uid(2), roleId: uid(32) }],
    });
    expect(
      (screen.getByRole('combobox', { name: 'Vai trò Cơ sở Q1' }) as HTMLSelectElement).value,
    ).toBe(uid(32));
  });

  it('adds a branch the member lacks and removes a row', async () => {
    const calls = mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.method === 'PUT' ? json(member()) : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm cơ sở' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Cơ sở 2' }), uid(3));
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Vai trò Cơ sở Q3' }),
      uid(32),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        assignments: [
          { branchId: uid(2), roleId: uid(31) },
          { branchId: uid(3), roleId: uid(32) },
        ],
      }),
    );
  });

  it('signs a device out only after confirmation, and all devices through another one', async () => {
    const calls = mockApi(routes(ownerMe, () => member()));
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất thiết bị Máy 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Đăng xuất thiết bị?' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(
        `/users/${ID}/sessions/${uid(61)}`,
      ),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất tất cả thiết bị' }));
    const all = await screen.findByRole('dialog', { name: 'Đăng xuất tất cả thiết bị?' });
    await userEvent.click(within(all).getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'DELETE').pop()?.path).toBe(`/users/${ID}/sessions`),
    );
  });

  it('edits the name and sends a phone or email only when typed', async () => {
    const calls = mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.method === 'PATCH' ? json(member()) : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa thông tin' });
    const name = within(dialog).getByLabelText('Họ tên');
    await userEvent.clear(name);
    await userEvent.type(name, 'Lan Nguyễn');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ fullName: 'Lan Nguyễn' }),
    );
  });

  it('never sends an empty or half-filled set of roles', async () => {
    const calls = mockApi(routes(ownerMe, () => member()));
    renderScreen(<StaffDetail id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Gỡ Cơ sở Q1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Chọn đủ cơ sở và vai trò');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('keeps an unsaved role edit when the member is refetched', async () => {
    mockApi(routes(ownerMe, () => member()));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<StaffDetail id={ID} />, client);
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Vai trò Cơ sở Q1' }),
      uid(32),
    );
    await client.refetchQueries({ queryKey: ['staff', 'detail', ID] });
    expect(
      (screen.getByRole('combobox', { name: 'Vai trò Cơ sở Q1' }) as HTMLSelectElement).value,
    ).toBe(uid(32));
  });

  it('starts every edit-info dialog from the stored name and forgets a cancelled draft', async () => {
    const calls = mockApi(
      routes(
        ownerMe,
        () => member(),
        (c) => (c.method === 'PATCH' ? json(member()) : undefined),
      ),
    );
    renderScreen(<StaffDetail id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    let dialog = await screen.findByRole('dialog', { name: 'Sửa thông tin' });
    await userEvent.clear(within(dialog).getByLabelText('Họ tên'));
    await userEvent.type(within(dialog).getByLabelText('Họ tên'), 'Tên nháp');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    dialog = await screen.findByRole('dialog', { name: 'Sửa thông tin' });
    expect((within(dialog).getByLabelText('Họ tên') as HTMLInputElement).value).toBe(
      'Nguyễn Thị Lan',
    );
    // Nothing changed: it closes without a request.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('shows a load error with retry and logout, not "no permission", when /me fails', async () => {
    mockApi((c) => (c.path === '/me' ? problem(500, 'INTERNAL_ERROR') : undefined));
    renderScreen(<StaffDetail id={ID} />);
    expect(
      await screen.findByRole('heading', { name: 'Không tải được thông tin tài khoản' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đăng xuất' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeNull();
  });

  it('toasts a failed unlock even when a refetch already changed the status meanwhile', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const base = routes(ownerMe, () => member({ status: 'disabled' }));
    mockApi((c) =>
      c.path.endsWith('/enable') ? gate.then(() => problem(409, 'STATUS_UNCHANGED')) : base(c),
    );
    renderScreen(<StaffDetail id={ID} />, client);
    await userEvent.click(await screen.findByRole('button', { name: 'Mở khóa tài khoản' }));
    // While the request is out, another tab unlocked the account: the screen now shows "active".
    client.setQueryData(['staff', 'detail', ID], member({ status: 'active' }));
    release();
    expect(
      (await screen.findAllByText('Chưa thực hiện được. Thử lại sau ít phút.')).length,
    ).toBeGreaterThan(0);
  });
});
