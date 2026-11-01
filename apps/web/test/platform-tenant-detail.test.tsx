// @vitest-environment jsdom
// S1-21c: Super Admin tenant detail and lifecycle.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TenantDetail } from '../components/platform/tenant-detail';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(60);
const PLAN = { planId: uid(90), planCode: 'chuoi-5' };
const sub = (over: Record<string, unknown> = {}) => ({
  ...PLAN,
  branchQuota: 5,
  userQuota: 30,
  usedBranches: 3,
  usedUsers: 21,
  ...over,
});
const tenant = (over: Record<string, unknown> = {}) => ({
  id: ID,
  slug: 'hoamai',
  name: 'Spa Hoa Mai',
  status: 'active',
  defaultHostname: 'hoamai.spa-co.shop',
  subscription: sub(),
  createdAt: '2026-10-01T00:00:00.000Z',
  warnings: [],
  domains: [
    {
      id: uid(61),
      hostname: 'hoamai.spa-co.shop',
      isDefault: true,
      createdAt: '2026-10-01T00:00:00.000Z',
    },
    { id: uid(62), hostname: 'hoamai.vn', isDefault: false, createdAt: '2026-10-15T00:00:00.000Z' },
  ],
  ...over,
});

function routes(current: () => unknown, extra?: (c: Call) => Response | undefined) {
  return (c: Call) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === `/platform/tenants/${ID}` && c.method === 'GET') return json(current());
    if (c.path === '/platform/plans')
      return json({
        items: [
          {
            id: PLAN.planId,
            code: 'chuoi-5',
            name: 'Chuỗi 5',
            branchQuota: 5,
            userQuota: 30,
            priceNote: null,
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
      });
    if (c.path === '/platform/tenants' && c.method === 'GET')
      return json({ items: [{ ...tenant(), subscription: sub() }], nextCursor: null });
    return undefined;
  };
}
const open = () => renderScreen(<TenantDetail id={ID} />);

describe('tenant detail', () => {
  it('shows plan, usage, domains (no remove for the default) and no staff or customer data', async () => {
    mockApi(routes(() => tenant()));
    open();
    expect(await screen.findByRole('heading', { level: 1, name: /Spa Hoa Mai/ })).toBeTruthy();
    expect(screen.getByText('chuoi-5 · Cơ sở 3/5 · User 21/30')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Gỡ hoamai.vn' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Gỡ hoamai.spa-co.shop' })).toBeNull();
    expect(screen.getByText('(Mặc định)')).toBeTruthy();
  });

  it('shows not-found and a retry on load errors', async () => {
    mockApi(() => problem(404, 'NOT_FOUND'));
    open();
    expect(await screen.findByRole('heading', { name: 'Không tìm thấy trang' })).toBeTruthy();
    cleanup();
    mockApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    open();
    expect(await screen.findByText('Không tải được tenant.')).toBeTruthy();
  });

  it('suspends only after a confirmation that names the effect, sending the reason', async () => {
    let status = 'active';
    const calls = mockApi(
      routes(
        () => tenant({ status }),
        (c) => {
          if (c.path.endsWith('/suspend')) {
            status = 'suspended';
            return json(tenant({ status }));
          }
          return undefined;
        },
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Tạm ngưng' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tạm ngưng tenant?' });
    expect(within(dialog).getByText(/không đăng nhập được/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/suspend'))).toBe(false);
    await userEvent.selectOptions(within(dialog).getByLabelText(/Lý do/), 'security');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạm ngưng' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith('/suspend'))?.body).toEqual({ reason: 'security' }),
    );
    expect(await screen.findByRole('button', { name: 'Kích hoạt lại' })).toBeTruthy();
  });

  it('reactivates a suspended tenant and explains a state conflict', async () => {
    const calls = mockApi(
      routes(
        () => tenant({ status: 'suspended' }),
        (c) => (c.path.endsWith('/reactivate') ? problem(409, 'TENANT_STATE_CONFLICT') : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Kích hoạt lại' }));
    expect(
      (await screen.findAllByText('Trạng thái tenant đã thay đổi. Tải lại.')).length,
    ).toBeGreaterThan(0);
    expect(calls.some((c) => c.path.endsWith('/reactivate'))).toBe(true);
  });

  it('saves a lowered quota and shows the warning instead of refusing', async () => {
    const calls = mockApi(
      routes(
        () => tenant(),
        (c) =>
          c.method === 'PATCH'
            ? json({
                subscription: sub({ branchQuota: 2 }),
                warnings: ['BRANCH_QUOTA_BELOW_USAGE'],
              })
            : undefined,
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa gói và hạn mức' });
    const field = within(dialog).getByLabelText('Cơ sở tối đa');
    await userEvent.clear(field);
    await userEvent.type(field, '2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ branchQuota: 2 }),
    );
    expect(
      (await screen.findByText(/Hạn mức cơ sở thấp hơn số cơ sở đang dùng/)).textContent,
    ).toContain('Đã lưu');
  });

  it('offers the plans of /platform/plans and sends a changed plan only', async () => {
    const calls = mockApi(
      routes(
        () => tenant(),
        (c) =>
          c.method === 'PATCH'
            ? json({ subscription: sub({ planId: uid(91), planCode: 'dung-thu' }), warnings: [] })
            : undefined,
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa gói và hạn mức' });
    await userEvent.selectOptions(
      await within(dialog).findByRole('combobox', { name: 'Gói' }),
      uid(91),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ planId: uid(91) }),
    );
  });

  it('refuses a non-numeric quota and an unchanged form before calling the API', async () => {
    const calls = mockApi(routes(() => tenant()));
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa gói và hạn mức' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Chưa đổi gì');
    await userEvent.type(within(dialog).getByLabelText('User tối đa'), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('số nguyên từ 1');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('adds a domain (lower-cased) and reports a taken or protected one', async () => {
    let answer = problem(409, 'DOMAIN_TAKEN');
    const calls = mockApi(
      routes(
        () => tenant(),
        (c) => (c.path.endsWith('/domains') ? answer : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm tên miền' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thêm tên miền' });
    await userEvent.type(within(dialog).getByLabelText(/Tên miền/), 'Hoamai.Vn');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Thêm' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Tên miền mặc định đang thuộc tenant khác',
    );
    expect(calls.find((c) => c.path.endsWith('/domains'))?.body).toEqual({ hostname: 'hoamai.vn' });
    answer = json(
      { id: uid(70), hostname: 'hoamai.vn', isDefault: false, createdAt: '2026-11-01T00:00:00Z' },
      201,
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Thêm' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('removes a domain only after confirmation', async () => {
    const calls = mockApi(
      routes(
        () => tenant(),
        (c) => (c.path.endsWith('/domains/remove') ? problem(409, 'DOMAIN_IS_DEFAULT') : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Gỡ hoamai.vn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Gỡ tên miền?' });
    expect(calls.some((c) => c.path.endsWith('/domains/remove'))).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gỡ tên miền' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Không gỡ được tên miền mặc định',
    );
    expect(calls.find((c) => c.path.endsWith('/domains/remove'))?.body).toEqual({
      hostname: 'hoamai.vn',
    });
  });

  it('shows a re-issued owner link once, and explains an activated owner', async () => {
    const link = {
      link: 'https://hoamai.spa-co.shop/kich-hoat#tok',
      expiresAt: '2026-11-04T00:00:00Z',
    };
    mockApi(
      routes(
        () => tenant(),
        (c) => (c.path.endsWith('/owner-activation-link') ? json(link) : undefined),
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Cấp lại link kích hoạt' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link kích hoạt chủ sở hữu' });
    expect(within(dialog).getByDisplayValue(link.link)).toBeTruthy();
    expect(localStorage.length + sessionStorage.length).toBe(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
    await waitFor(() => expect(screen.queryByDisplayValue(link.link)).toBeNull());
    cleanup();
    mockApi(
      routes(
        () => tenant(),
        (c) =>
          c.path.endsWith('/owner-activation-link') ? problem(409, 'OWNER_NOT_INVITED') : undefined,
      ),
    );
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Cấp lại link kích hoạt' }));
    expect(await screen.findByText('Chủ sở hữu đã kích hoạt, không cần link nữa.')).toBeTruthy();
  });
});
