// @vitest-environment jsdom
// S3-00d3: "Nhân viên & quyền" as two route tabs, the staff table, the role cards and the editor
// frame. Tabs are display only: a route without its permission keeps the forbidden page.
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RoleDetail } from '../components/roles/role-detail';
import { RolesPage } from '../components/roles/roles-page';
import { StaffPage } from '../components/staff/staff-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  renderScreen,
  roleOf,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const staff = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  fullName: `Nhân viên ${n}`,
  phone: null,
  email: `nv${n}@spa.vn`,
  status: 'active',
  lastLoginAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  memberships: [
    { branch: { id: uid(2), name: 'Cơ sở Q1' }, role: roleOf(31, 'Quản lý', 'manager') },
  ],
  hasHiddenMemberships: false,
  ...over,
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
const roleList = {
  items: [
    summary(0, 'Chủ sở hữu', 'owner'),
    summary(1, 'Quản lý', 'manager'),
    summary(2, 'Lễ tân'),
  ],
  nextCursor: null,
};
const custom = {
  ...summary(2, 'Lễ tân'),
  grants: [{ permission: 'chat.view', scope: 'assigned' }],
};

function routes(me: unknown) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/roles') return json(roleList);
    if (c.path === `/roles/${custom.id}`) return json(custom);
    if (c.path === '/tenant/subscription')
      return json({
        plan: {},
        branchQuota: 3,
        userQuota: 30,
        usedBranches: 2,
        usedUsers: 21,
        startsAt: '2026-01-01T00:00:00Z',
        endsAt: null,
      });
    if (c.path === '/users')
      return json({
        items: [
          staff(1, { phone: '09xx xxx 678', email: null }),
          staff(2, { status: 'invited' }),
          staff(3, { status: 'disabled' }),
        ],
        nextCursor: null,
        total: 3,
      });
    return undefined;
  };
}
async function tabs() {
  return within(
    await screen.findByRole('navigation', { name: 'Mục nhân viên và quyền' }),
  ).getAllByRole('link');
}

describe('staff and roles frame', () => {
  it('shows the owner both tabs, one page heading, the eyebrow, the invite button and the count', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<StaffPage />);
    const links = await tabs();
    expect(
      links.map((l) => [l.textContent, l.getAttribute('href'), l.getAttribute('aria-current')]),
    ).toEqual([
      ['Nhân viên', '/nhan-vien', 'page'],
      ['Vai trò & quyền', '/vai-tro', null],
    ]);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Nhân viên & phân quyền' })).toBeTruthy();
    expect(screen.getByText('Cùng nhau tạo nên khác biệt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mời nhân viên' })).toBeTruthy();
    expect(await screen.findByText('3 nhân viên')).toBeTruthy();
  });

  it('shows only the tab each permission allows', async () => {
    mockApi(routes(managerMe));
    renderScreen(<StaffPage />);
    expect((await tabs()).map((l) => l.textContent)).toEqual(['Nhân viên']);
    cleanup();
    mockApi(routes({ ...managerMe, permissions: { 'role.manage': ALL } }));
    renderScreen(<RolesPage />);
    const links = await tabs();
    expect(links.map((l) => [l.textContent, l.getAttribute('aria-current')])).toEqual([
      ['Vai trò & quyền', 'page'],
    ]);
  });

  it('keeps forbidden routes outside the frame and never asks for their data', async () => {
    let calls = mockApi(routes({ ...managerMe, permissions: { 'role.manage': ALL } }));
    renderScreen(<StaffPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Nhân viên & phân quyền' })).toBeNull();
    expect(calls.some((c) => c.path === '/users')).toBe(false);
    cleanup();
    calls = mockApi(routes(managerMe));
    renderScreen(<RolesPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Mục nhân viên và quyền' })).toBeNull();
    expect(calls.some((c) => c.path === '/roles')).toBe(false);
  });

  it('draws the staff as one labelled table with status badges and no inline role or lock control', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<StaffPage />);
    const table = await screen.findByRole('table', { name: 'Danh sách nhân viên' });
    expect(screen.getAllByRole('table', { name: 'Danh sách nhân viên' })).toHaveLength(1);
    expect(screen.queryByRole('list', { name: 'Danh sách nhân viên' })).toBeNull();
    const cells = within(table).getAllByRole('cell');
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) expect(cell.getAttribute('data-label')).toBeTruthy();
    for (const text of ['Đang hoạt động', 'Chờ kích hoạt', 'Đã khóa'])
      expect(within(table).getByText(text)).toBeTruthy();
    expect(screen.getAllByText('09xx xxx 678')).toHaveLength(1);
    expect(screen.queryByRole('combobox', { name: /^Vai trò của / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Khóa tài khoản' })).toBeNull();
  });

  it('draws the roles as cards with a lock, system or custom badge and the existing actions', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<RolesPage />);
    const list = await screen.findByRole('list', { name: 'Danh sách vai trò' });
    const card = (name: string) =>
      within(list)
        .getAllByRole('listitem')
        .find((item) => within(item).queryByRole('heading', { name }))!;
    const owner = card('Chủ sở hữu');
    expect(within(owner).getByText('Bị khóa')).toBeTruthy();
    expect(
      within(owner)
        .getAllByRole('link')
        .map((l) => l.getAttribute('aria-label')),
    ).toEqual(['Xem Chủ sở hữu']);
    expect(within(owner).queryAllByRole('button')).toHaveLength(0);
    const manager = card('Quản lý');
    expect(within(manager).getByText('Vai trò hệ thống')).toBeTruthy();
    expect(within(manager).getByRole('button', { name: 'Nhân bản Quản lý' })).toBeTruthy();
    const desk = card('Lễ tân');
    expect(within(desk).getByText('Vai trò tùy chỉnh')).toBeTruthy();
    expect(within(desk).getByRole('link', { name: 'Sửa Lễ tân' })).toBeTruthy();
    expect(within(desk).getByRole('button', { name: 'Nhân bản Lễ tân' })).toBeTruthy();
    expect(within(desk).getByRole('button', { name: 'Xóa Lễ tân' })).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain('Không thể cấp quyền lớn hơn của bạn.');
    expect(screen.queryByText(/quyền được cấp/)).toBeNull();
    expect(screen.queryByText(/Phạm vi:/)).toBeNull();
  });
});

describe('role editor frame', { timeout: 30_000 }, () => {
  it('names the owner-only Zalo rule and the separate sensitive group, still with no Zalo choice', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<RoleDetail id={custom.id} />);
    expect(
      await screen.findByText(
        'Quyền kết nối Zalo chỉ thuộc vai trò hệ thống, không cấp được cho vai trò tùy chỉnh.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Quyền nhạy cảm · Tách riêng' })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Kết nối Zalo/ })).toBeNull();
  });
});
