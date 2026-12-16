// @vitest-environment jsdom
// S1-19c: tenant and branch settings, for the owner and for a user without tenant.settings.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGACY_BRAND_COLOR_HEX } from '@spamkt/shared';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BranchesPage, SettingsPage } from '../components/settings/settings-page';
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

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tenant = (over: Record<string, unknown> = {}) => ({
  id: uid(70),
  name: 'Spa Hoa Mai',
  slug: 'hoamai',
  defaultHostname: 'hoamai.spa.localhost',
  logoUrl: null,
  settings: { loginOtp: 'off', brandColor: LEGACY_BRAND_COLOR_HEX.teal },
  warnings: [],
  ...over,
});
const branch = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(2 + n),
  name: `Cơ sở ${n}`,
  address: `Số ${n} Lê Lợi`,
  phone: null,
  status: 'active',
  ...over,
});

function routes(me: unknown, extra?: (c: Call) => Response | undefined) {
  return (c: Call) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant' && c.method === 'GET') return json(tenant());
    if (c.path === '/tenant/subscription')
      return json({
        plan: { code: 'pro', name: 'Chuyên nghiệp', active: true, features: [] },
        branchQuota: 3,
        userQuota: 30,
        usedBranches: 2,
        usedUsers: 21,
        startsAt: '2026-01-01T00:00:00Z',
        endsAt: null,
      });
    if (c.path === '/branches' && c.method === 'GET')
      return json({ items: [branch(1), branch(2)], nextCursor: null });
    return undefined;
  };
}

describe('settings page', () => {
  it('shows the forbidden page without tenant.settings and calls nothing else', async () => {
    const calls = mockApi(routes(managerMe));
    renderScreen(<SettingsPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/tenant' || c.path === '/branches')).toBe(false);
  });

  it('shows the spa and its brand colour to an owner', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<SettingsPage />);
    expect(((await screen.findByLabelText('Tên spa')) as HTMLInputElement).value).toBe(
      'Spa Hoa Mai',
    );
    expect((screen.getByRole('radio', { name: 'Xanh ngọc' }) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('shows branches and branch usage on the branch tab', async () => {
    mockApi(routes(ownerMe));
    renderScreen(<BranchesPage />);
    expect(await screen.findByText('Cơ sở 2')).toBeTruthy();
    expect(screen.getByText('Đang dùng 2/3 cơ sở của gói')).toBeTruthy();
  });

  it('saves name, colour and the login code in one request', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.method === 'PATCH' && c.path === '/tenant'
          ? json(tenant({ name: 'Spa Mới' }))
          : undefined,
      ),
    );
    renderScreen(<SettingsPage />);
    const name = await screen.findByLabelText('Tên spa');
    await userEvent.clear(name);
    await userEvent.type(name, 'Spa Mới');
    await userEvent.click(screen.getByRole('radio', { name: 'Tím' }));
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Yêu cầu mã xác thực khi đăng nhập' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        name: 'Spa Mới',
        brandColor: LEGACY_BRAND_COLOR_HEX.violet,
        loginOtp: 'on',
      }),
    );
  });

  it('omits the brand colour from the PATCH when it was not touched or only retyped in capitals', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.method === 'PATCH' && c.path === '/tenant'
          ? json(tenant({ name: 'Spa Mới' }))
          : undefined,
      ),
    );
    renderScreen(<SettingsPage />);
    const name = await screen.findByLabelText('Tên spa');
    await userEvent.clear(name);
    await userEvent.type(name, 'Spa Mới');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      name: 'Spa Mới',
      loginOtp: 'off',
    });

    const code = screen.getByLabelText('Mã màu');
    await userEvent.clear(code);
    await userEvent.type(code, LEGACY_BRAND_COLOR_HEX.teal.toUpperCase());
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'PATCH')[1]?.body).toEqual({
      name: 'Spa Mới',
      loginOtp: 'off',
    });
  });

  it('does not send an invalid colour code', async () => {
    const calls = mockApi(routes(ownerMe));
    renderScreen(<SettingsPage />);
    const code = await screen.findByLabelText('Mã màu');
    await userEvent.clear(code);
    await userEvent.type(code, `#${'12345'}`);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    expect(screen.getByText('Nhập mã màu gồm # và 6 ký tự thập lục phân.')).toBeTruthy();
  });

  it('tells the owner when the server darkened the colour', async () => {
    const darkened = `#${'123456'}`;
    mockApi(
      routes(ownerMe, (c) =>
        c.method === 'PATCH' && c.path === '/tenant'
          ? json(
              tenant({
                settings: { loginOtp: 'off', brandColor: darkened },
                warnings: ['BRAND_COLOR_DARKENED'],
              }),
            )
          : undefined,
      ),
    );
    renderScreen(<SettingsPage />);
    await userEvent.click(await screen.findByRole('radio', { name: 'Tím' }));
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(
      await screen.findByText(`Màu đã được làm tối thành ${darkened} để chữ dễ đọc.`),
    ).toBeTruthy();
  });

  it('keeps what was typed and explains when the code cannot be turned on', async () => {
    mockApi(
      routes(ownerMe, (c) =>
        c.method === 'PATCH' ? problem(409, 'OTP_CHANNEL_UNAVAILABLE') : undefined,
      ),
    );
    renderScreen(<SettingsPage />);
    await userEvent.click(
      await screen.findByRole('checkbox', { name: 'Yêu cầu mã xác thực khi đăng nhập' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa có kênh gửi mã');
    expect(
      (
        screen.getByRole('checkbox', {
          name: 'Yêu cầu mã xác thực khi đăng nhập',
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
  });
});

describe('branches', () => {
  it('adds a branch and reports a full quota without closing the dialog', async () => {
    let quotaFull = true;
    const calls = mockApi(
      routes(ownerMe, (c) => {
        if (c.method === 'POST' && c.path === '/branches')
          return quotaFull ? problem(409, 'BRANCH_QUOTA_EXCEEDED') : json(branch(3), 201);
        return undefined;
      }),
    );
    renderScreen(<BranchesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm cơ sở' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thêm cơ sở' });
    await userEvent.type(within(dialog).getByLabelText('Tên cơ sở'), 'Thủ Đức');
    await userEvent.type(within(dialog).getByLabelText('SĐT cơ sở'), '+842838123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('hết số cơ sở');
    quotaFull = false;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.method === 'POST').pop()?.body).toEqual({
      name: 'Thủ Đức',
      address: null,
      phone: '+842838123456',
    });
  });

  it('asks for a name, and edits an existing branch with its values', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.method === 'PATCH' && c.path.startsWith('/branches/') ? json(branch(1)) : undefined,
      ),
    );
    renderScreen(<BranchesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa Cơ sở 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa cơ sở' });
    expect((within(dialog).getByLabelText('Địa chỉ') as HTMLInputElement).value).toBe(
      'Số 1 Lê Lợi',
    );
    await userEvent.clear(within(dialog).getByLabelText('Tên cơ sở'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Nhập tên cơ sở');
    await userEvent.type(within(dialog).getByLabelText('Tên cơ sở'), 'Q1 mới');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.path).toBe(`/branches/${uid(3)}`),
    );
  });

  it('stops a branch only after confirmation, and explains the last-active rule', async () => {
    const calls = mockApi(
      routes(ownerMe, (c) =>
        c.path.endsWith('/archive') ? problem(409, 'BRANCH_LAST_ACTIVE') : undefined,
      ),
    );
    renderScreen(<BranchesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Ngừng hoạt động Cơ sở 2' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ngừng hoạt động cơ sở?' });
    expect(calls.some((c) => c.path.endsWith('/archive'))).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ngừng hoạt động' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'cơ sở hoạt động cuối cùng',
    );
  });
});
