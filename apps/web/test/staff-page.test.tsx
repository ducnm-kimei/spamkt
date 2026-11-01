// @vitest-environment jsdom
// S1-19a: staff list and the create dialog, for the owner and for a manager with fewer rights.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { StaffPage } from '../components/staff/staff-page';
import { assignableBranches, assignableRoles } from '../lib/staff/assignable';
import { staffErrorKey } from '../lib/staff/errors';
import { ApiError } from '../lib/api/client';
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

const staff = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  fullName: `Nhân viên ${n}`,
  phone: '09xx xxx 678',
  email: null,
  status: 'active',
  lastLoginAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  memberships: [
    { branch: { id: uid(2), name: 'Cơ sở Q1' }, role: roleOf(31, 'Quản lý', 'manager') },
  ],
  hasHiddenMemberships: false,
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
const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  items,
  nextCursor: null,
  total: items.length,
  ...extra,
});

function routes(
  me: unknown,
  list: (c: Call) => unknown,
  extra?: (c: Call) => Response | undefined,
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/roles') return json(roles);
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
    if (c.path === '/users' && c.method === 'GET') return json(list(c));
    return extra?.(c);
  };
}

describe('staff list', () => {
  it('shows the owner every column, the hidden-branch label and the plan usage', async () => {
    mockApi(
      routes(ownerMe, () =>
        page([
          staff(1),
          staff(2, {
            status: 'invited',
            phone: null,
            email: 'ha@spa.vn',
            memberships: [],
            hasHiddenMemberships: true,
          }),
        ]),
      ),
    );
    renderScreen(<StaffPage />);
    expect(await screen.findByRole('heading', { level: 1, name: /Nhân viên/ })).toBeTruthy();
    const table = await screen.findByRole('table', { name: 'Danh sách nhân viên' });
    expect(within(table).getByText('Cơ sở Q1 · Quản lý')).toBeTruthy();
    expect(within(table).getByText('Cơ sở khác')).toBeTruthy();
    expect(within(table).getByText('Chờ kích hoạt')).toBeTruthy();
    expect(within(table).getByText('09xx xxx 678')).toBeTruthy();
    expect(await screen.findByText('Đang dùng 21/30 tài khoản của gói')).toBeTruthy();
    expect(within(table).getByRole('link', { name: 'Nhân viên 1' }).getAttribute('href')).toBe(
      `/nhan-vien/${uid(41)}`,
    );
  });

  it('does not read the plan or the role list for a manager', async () => {
    const calls = mockApi(routes(managerMe, () => page([staff(1)])));
    renderScreen(<StaffPage />);
    await screen.findByRole('table', { name: 'Danh sách nhân viên' });
    expect(screen.queryByText(/Đang dùng/)).toBeNull();
    expect(calls.some((c) => c.path === '/roles' || c.path === '/tenant/subscription')).toBe(false);
  });

  it('shows the forbidden page without user.manage and never asks for the list', async () => {
    const calls = mockApi(routes({ ...managerMe, permissions: {} }, () => page([])));
    renderScreen(<StaffPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/users')).toBe(false);
  });

  it('sends search and filters to the server and says when nothing matches', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) => (c.search.includes('q=zzz') ? page([]) : page([staff(1)]))),
    );
    renderScreen(<StaffPage />);
    await screen.findByRole('table');
    expect(calls.find((c) => c.path === '/users')?.search).toContain('status=active');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm: tên, SĐT, email' }), 'zzz');
    expect(await screen.findByText('Không có nhân viên khớp bộ lọc.')).toBeTruthy();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'disabled');
    await waitFor(() => expect(calls.some((c) => c.search.includes('status=disabled'))).toBe(true));
  });

  it('loads more with the cursor, shows an empty state and a retry on error', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.search.includes('cursor=')
          ? page([staff(2)])
          : page([staff(1)], { nextCursor: 'abc', total: 2 }),
      ),
    );
    renderScreen(<StaffPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findAllByText('Nhân viên 2')).toBeTruthy();
    expect(calls.some((c) => c.search.includes('cursor=abc'))).toBe(true);
    cleanup();
    mockApi(routes(ownerMe, () => page([])));
    renderScreen(<StaffPage />);
    expect(await screen.findByText(/Chưa có nhân viên nào/)).toBeTruthy();
    cleanup();
    mockApi((c) =>
      c.path === '/users'
        ? problem(503, 'SERVICE_UNAVAILABLE')
        : routes(ownerMe, () => page([]))(c),
    );
    renderScreen(<StaffPage />);
    expect(await screen.findByText('Không tải được danh sách nhân viên.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});

describe('create dialog', () => {
  async function open() {
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm nhân viên' }));
    return screen.findByRole('dialog', { name: 'Thêm nhân viên' });
  }
  async function fill(dialog: HTMLElement, branch: string, role: string) {
    await userEvent.type(within(dialog).getByLabelText('Họ tên'), 'Lê Thu Hà');
    await userEvent.type(within(dialog).getByLabelText('Email'), 'ha@spa.vn');
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở 1'), branch);
    await userEvent.selectOptions(within(dialog).getByLabelText('Role 1'), role);
  }

  it('creates the member and shows the activation link once, then forgets it', async () => {
    const calls = mockApi(
      routes(
        ownerMe,
        () => page([staff(1)]),
        (c) =>
          c.path === '/users' && c.method === 'POST'
            ? json(
                {
                  user: staff(9, { fullName: 'Lê Thu Hà' }),
                  activation: {
                    link: 'https://hoamai.spa.vn/kich-hoat#tok',
                    expiresAt: '2026-11-04T00:00:00Z',
                  },
                },
                201,
              )
            : undefined,
      ),
    );
    renderScreen(<StaffPage />);
    const dialog = await open();
    await fill(dialog, uid(2), uid(32));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo nhân viên' }));
    expect(
      await within(dialog).findByDisplayValue('https://hoamai.spa.vn/kich-hoat#tok'),
    ).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      fullName: 'Lê Thu Hà',
      email: 'ha@spa.vn',
      assignments: [{ branchId: uid(2), roleId: uid(32) }],
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xong' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm nhân viên' }));
    expect(screen.queryByDisplayValue('https://hoamai.spa.vn/kich-hoat#tok')).toBeNull();
  });

  it('offers "Toàn chuỗi" and the owner role to an owner, neither to a manager', async () => {
    mockApi(routes(ownerMe, () => page([])));
    renderScreen(<StaffPage />);
    let dialog = await open();
    expect(within(dialog).getByRole('option', { name: 'Toàn chuỗi' })).toBeTruthy();
    expect(within(dialog).getByRole('option', { name: 'Chủ sở hữu' })).toBeTruthy();
    cleanup();
    mockApi(routes(managerMe, () => page([])));
    renderScreen(<StaffPage />);
    dialog = await open();
    expect(within(dialog).queryByRole('option', { name: 'Toàn chuỗi' })).toBeNull();
    expect(within(dialog).queryByRole('option', { name: 'Chủ sở hữu' })).toBeNull();
    expect(within(dialog).getByRole('option', { name: 'Quản lý' })).toBeTruthy();
  });

  it('asks for the missing pieces before calling the API', async () => {
    const calls = mockApi(routes(ownerMe, () => page([])));
    renderScreen(<StaffPage />);
    const dialog = await open();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo nhân viên' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'ít nhất SĐT hoặc email',
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each([
    [403, 'ROLE_ESCALATION', 'không thể cấp role'],
    [409, 'USER_QUOTA_EXCEEDED', 'hết hạn mức'],
    [409, 'USER_IDENTIFIER_TAKEN', 'đã được nhân viên khác dùng'],
  ])('keeps the form and explains %s %s', async (status, code, text) => {
    mockApi(
      routes(
        ownerMe,
        () => page([]),
        (c) => (c.method === 'POST' ? problem(status, code) : undefined),
      ),
    );
    renderScreen(<StaffPage />);
    const dialog = await open();
    await fill(dialog, uid(2), uid(32));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo nhân viên' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(text);
    expect((within(dialog).getByLabelText('Họ tên') as HTMLInputElement).value).toBe('Lê Thu Hà');
  });
});

describe('assignable choices and error keys', () => {
  it('limits a manager to the branches and roles they hold', () => {
    const me = managerMe as never;
    expect(assignableBranches(me)).toEqual([{ value: uid(2), name: 'Cơ sở Q1' }]);
    expect(
      assignableRoles(me, [roleOf(30, 'Chủ sở hữu', 'owner'), roleOf(32, 'Sale', 'sale')]).map(
        (r) => r.name,
      ),
    ).toEqual(['Quản lý']);
  });
  it('maps codes to keys', () => {
    const err = (status: number, code: string) => new ApiError(status, null, '', code);
    expect(staffErrorKey(err(409, 'LAST_OWNER'))).toBe('lastOwner');
    expect(staffErrorKey(err(400, 'OWNER_ROLE_CHAIN_WIDE_ONLY'))).toBe('ownerChainWide');
    expect(staffErrorKey(err(404, 'NOT_FOUND'))).toBe('notFound');
    expect(staffErrorKey(new Error('x'))).toBe('generic');
  });
});
