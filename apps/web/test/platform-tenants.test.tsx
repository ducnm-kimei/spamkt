// @vitest-environment jsdom
// S1-21b: Super Admin tenant list and creation. A scripted fetch plays the platform API.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { slugProblem, TenantCreate } from '../components/platform/tenant-create';
import { TenantList } from '../components/platform/tenant-list';
import { json, mockApi, problem, renderScreen, uid, type Call } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PLAN = { planId: uid(90), planCode: 'chuoi-5' };
const sub = (over: Record<string, unknown> = {}) => ({
  ...PLAN,
  branchQuota: 5,
  userQuota: 30,
  usedBranches: 3,
  usedUsers: 21,
  ...over,
});
const tenant = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  slug: `spa${n}`,
  name: `Spa ${n}`,
  status: 'active',
  defaultHostname: `spa${n}.spa.localhost`,
  subscription: sub(),
  createdAt: '2026-10-01T00:00:00.000Z',
  ...over,
});
const PLANS = {
  items: [
    {
      id: PLAN.planId,
      code: 'chuoi-5',
      name: 'Chuỗi 5',
      branchQuota: 5,
      userQuota: 30,
      priceNote: '2.000.000 đ/tháng',
      active: true,
    },
    {
      id: uid(91),
      code: 'dung-thu',
      name: 'Dùng thử',
      branchQuota: 1,
      userQuota: 5,
      priceNote: null,
      active: true,
    },
  ],
};
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });

describe('tenant list', () => {
  it('shows plan, usage against quota, status, and flags a tenant over its quota', async () => {
    mockApi((c) =>
      c.path === '/platform/tenants'
        ? json(
            page([
              tenant(1),
              tenant(2, {
                status: 'suspended',
                subscription: sub({ usedBranches: 6, branchQuota: 5 }),
              }),
              tenant(3, { subscription: null }),
            ]),
          )
        : undefined,
    );
    renderScreen(<TenantList />);
    const table = await screen.findByRole('table', { name: 'Danh sách tenant' });
    expect(within(table).getByRole('link', { name: 'Spa 1' }).getAttribute('href')).toBe(
      `/quan-tri/tenant/${uid(41)}`,
    );
    expect(within(table).getAllByText('chuoi-5')).toHaveLength(2);
    expect(within(table).getByText('3/5')).toBeTruthy();
    expect(within(table).getAllByText('21/30')).toHaveLength(2);
    expect(within(table).getByText('Tạm ngưng')).toBeTruthy();
    expect(within(table).getByText('[Vượt hạn mức]')).toBeTruthy();
    expect(within(table).getByText('Chưa có gói')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tạo tenant' }).getAttribute('href')).toBe(
      '/quan-tri/tenant/moi',
    );
  });

  it('sends the search and status to the server, pages by cursor, and handles empty and error', async () => {
    const calls = mockApi((c: Call) => {
      if (c.path !== '/platform/tenants') return undefined;
      if (c.search.includes('cursor=c1')) return json(page([tenant(2)]));
      if (c.search.includes('q=zzz')) return json(page([]));
      return json(page([tenant(1)], 'c1'));
    });
    renderScreen(<TenantList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect((await screen.findAllByText('Spa 2')).length).toBeGreaterThan(0);
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Trạng thái' }),
      'suspended',
    );
    await waitFor(() =>
      expect(calls.some((c) => c.search.includes('status=suspended'))).toBe(true),
    );
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm tên hoặc slug' }), 'zzz');
    expect(await screen.findByText('Không có tenant khớp bộ lọc.')).toBeTruthy();
    cleanup();
    mockApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    renderScreen(<TenantList />);
    expect(await screen.findByText('Không tải được danh sách tenant.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});

describe('slugProblem', () => {
  it.each([
    ['hoamai', null],
    ['ab', 'slugBad'],
    ['Hoa-Mai', 'slugBad'],
    ['hoa--mai', 'slugBad'],
    ['-hoa', 'slugBad'],
    ['admin', 'slugReserved'],
    ['api', 'slugReserved'],
  ])('%s -> %s', (slug, expected) => {
    expect(slugProblem(slug)).toBe(expected);
  });
});

describe('tenant creation', () => {
  const routes = (extra?: (c: Call) => Response | undefined) => (c: Call) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === '/platform/plans') return json(PLANS);
    if (c.path === '/platform/tenants' && c.method === 'GET') return json(page([tenant(1)]));
    return undefined;
  };
  async function fill(slug = 'hoamai') {
    await userEvent.type(screen.getByLabelText('Tên spa'), 'Spa Hoa Mai');
    await userEvent.type(screen.getByLabelText('Slug'), slug);
    await userEvent.selectOptions(await screen.findByLabelText(/^Gói/), PLAN.planId);
    await userEvent.type(screen.getByLabelText('Tên cơ sở'), 'Q.1');
    await userEvent.type(screen.getByLabelText('Họ tên'), 'Nguyễn Văn Hùng');
    await userEvent.type(screen.getByLabelText('Email'), 'hung@hoamai.vn');
  }

  it('offers the plans known from existing tenants and creates, showing the owner link once', async () => {
    const created = {
      tenant: { ...tenant(9, { name: 'Spa Hoa Mai' }), domains: [], warnings: [] },
      ownerActivation: {
        link: 'https://hoamai.spa-co.shop/kich-hoat#tok',
        expiresAt: '2026-11-04T00:00:00Z',
      },
    };
    const calls = mockApi(routes((c) => (c.method === 'POST' ? json(created, 201) : undefined)));
    renderScreen(<TenantCreate />);
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Tạo tenant' }));
    expect(
      await screen.findByDisplayValue('https://hoamai.spa-co.shop/kich-hoat#tok'),
    ).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'Spa Hoa Mai',
      slug: 'hoamai',
      planId: PLAN.planId,
      firstBranchName: 'Q.1',
      owner: { fullName: 'Nguyễn Văn Hùng', email: 'hung@hoamai.vn' },
    });
    expect(screen.getByRole('link', { name: 'Mở tenant' }).getAttribute('href')).toBe(
      `/quan-tri/tenant/${uid(49)}`,
    );
    expect(localStorage.length + sessionStorage.length).toBe(0);
    await userEvent.click(screen.getByRole('button', { name: 'Tạo tenant khác' }));
    expect(screen.queryByDisplayValue('https://hoamai.spa-co.shop/kich-hoat#tok')).toBeNull();
  });

  it('sends the quotas only when typed', async () => {
    const calls = mockApi(
      routes((c) => (c.method === 'POST' ? problem(409, 'PROVISION_TENANT_EXISTS') : undefined)),
    );
    renderScreen(<TenantCreate />);
    await fill();
    await userEvent.type(screen.getByLabelText('Cơ sở tối đa'), '7');
    await userEvent.click(screen.getByRole('button', { name: 'Tạo tenant' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Slug này đã có tenant dùng.');
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ branchQuota: 7 });
    expect(calls.find((c) => c.method === 'POST')?.body).not.toHaveProperty('userQuota');
  });

  it('checks the slug as you type and does not submit a bad one', async () => {
    const calls = mockApi(routes());
    renderScreen(<TenantCreate />);
    await fill('admin');
    expect(screen.getByText('Slug này thuộc danh sách tên dành riêng.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Tạo tenant' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Nhập tên spa');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each([
    [422, 'PROVISION_SLUG_RESERVED', 'dành riêng'],
    [422, 'PROVISION_PLAN_UNKNOWN', 'Gói không tồn tại'],
    [409, 'PROVISION_DOMAIN_TAKEN', 'Tên miền mặc định'],
  ])('explains %s %s and keeps the form', async (status, code, text) => {
    mockApi(routes((c) => (c.method === 'POST' ? problem(status, code) : undefined)));
    renderScreen(<TenantCreate />);
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Tạo tenant' }));
    expect((await screen.findByRole('alert')).textContent).toContain(text);
    expect((screen.getByLabelText('Tên spa') as HTMLInputElement).value).toBe('Spa Hoa Mai');
  });

  it('lists the plans from /platform/plans even when there is no tenant yet, with their defaults', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/platform/plans') return json(PLANS);
      if (c.path === '/platform/tenants') return json(page([]));
      return undefined;
    });
    renderScreen(<TenantCreate />);
    const select = await screen.findByLabelText(/^Gói/);
    expect(
      within(select).getByRole('option', { name: 'Chuỗi 5 (chuoi-5) · 2.000.000 đ/tháng' }),
    ).toBeTruthy();
    expect(within(select).getByRole('option', { name: 'Dùng thử (dung-thu)' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/platform/tenants')).toBe(false);
    await userEvent.selectOptions(select, uid(91));
    expect((screen.getByLabelText('Cơ sở tối đa') as HTMLInputElement).placeholder).toBe('1');
    expect((screen.getByLabelText('User tối đa') as HTMLInputElement).placeholder).toBe('5');
    await userEvent.selectOptions(select, PLAN.planId);
    expect((screen.getByLabelText('Cơ sở tối đa') as HTMLInputElement).placeholder).toBe('5');
  });

  it('says so when no plan is on sale', async () => {
    mockApi((c) => (c.path === '/platform/plans' ? json({ items: [] }) : undefined));
    renderScreen(<TenantCreate />);
    expect(await screen.findByText('Chưa có gói nào đang bán để chọn.')).toBeTruthy();
  });
});
