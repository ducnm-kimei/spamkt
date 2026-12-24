// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '../components/channel/channel-page';
import { AppearancePage, BranchesPage, SettingsPage } from '../components/settings/settings-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'channel.view': ALL, 'channel.connect': ALL },
};
const branch = (n: number, status = 'active') => ({
  id: uid(n + 2),
  name: `Cơ sở ${n}`,
  address: `Số ${n} Lê Lợi`,
  phone: '09xx xxx 123',
  status,
});
function routes(me: unknown, options: { usedBranches?: number; branches?: unknown[] } = {}) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (c.path === '/tenant/subscription')
      return json({
        plan: { code: 'pro', name: 'Chuyên nghiệp', active: true, features: [] },
        branchQuota: 3,
        userQuota: 30,
        usedBranches: options.usedBranches ?? 2,
        usedUsers: 21,
        startsAt: '2026-01-01T00:00:00Z',
        endsAt: null,
      });
    if (c.path === '/branches')
      return json({ items: options.branches ?? [branch(1), branch(2)], nextCursor: null });
    if (c.path === '/channel-accounts/health')
      return json({ items: [], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
    if (c.path.startsWith('/channel-accounts')) return json({ items: [], nextCursor: null });
    return undefined;
  };
}
async function tabs() {
  return within(await screen.findByRole('navigation', { name: 'Mục cài đặt' })).getAllByRole(
    'link',
  );
}

describe('settings route tabs', () => {
  it('shows seven ordered owner tabs, a single page heading and the tenant eyebrow', async () => {
    mockApi(routes(owner));
    renderScreen(<SettingsPage />);
    const links = await tabs();
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Thông tin spa', '/cai-dat'],
      ['Cơ sở', '/cai-dat/co-so'],
      ['Kết nối Zalo', '/cai-dat/kenh-zalo'],
      ['Dữ liệu khách', '/cai-dat/du-lieu-khach'],
      ['Campaign', '/cai-dat/campaign'],
      ['Thông báo', '/cai-dat/thong-bao'],
      ['Giao diện', '/cai-dat/giao-dien'],
      ['Cài ứng dụng', '/cai-dat/ung-dung'],
    ]);
    expect(links.map((link) => link.getAttribute('aria-current'))).toEqual([
      'page',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Cài đặt' })).toBeTruthy();
    expect(await screen.findByText('Không gian của riêng Spa Hoa Mai')).toBeTruthy();
    expect(screen.getByText('Múi giờ')).toBeTruthy();
    expect(screen.getByText('Việt Nam · Asia/Ho_Chi_Minh')).toBeTruthy();
    expect(screen.queryByText('Đặt lại dữ liệu demo')).toBeNull();
    expect(screen.queryByText(/lavender/i)).toBeNull();
  });

  it('shows channel, notifications and appearance to a channel manager', async () => {
    mockApi(
      routes({ ...managerMe, permissions: { ...managerMe.permissions, 'channel.view': ALL } }),
    );
    renderScreen(<ChannelPage />);
    const links = await tabs();
    expect(links.map((link) => link.textContent)).toEqual([
      'Kết nối Zalo',
      'Thông báo',
      'Giao diện',
      'Cài ứng dụng',
    ]);
    expect(links.map((link) => link.getAttribute('aria-current'))).toEqual([
      'page',
      null,
      null,
      null,
    ]);
  });

  it.each([
    ['chat.assign', true],
    ['chat.view', false],
  ] as const)('shows the quick replies tab by permission (%s: %s)', async (permission, shown) => {
    mockApi(routes({ ...managerMe, permissions: { 'channel.view': ALL, [permission]: ALL } }));
    renderScreen(<ChannelPage />);
    const links = await tabs();
    expect(links.map((link) => link.textContent).includes('Tin mẫu')).toBe(shown);
    if (shown)
      expect(links.find((link) => link.textContent === 'Tin mẫu')?.getAttribute('href')).toBe(
        '/cai-dat/tin-mau',
      );
  });

  // S32-06b: the voucher catalogue belongs to the whole spa, so a branch scope never sees its tab.
  it.each([
    ['all', ALL, true],
    ['branch', { all: false, branchIds: [uid(2)], assigned: false, own: false }, false],
  ] as const)('shows the Voucher tab for booking.settings at scope %s: %s', async (...args) => {
    const [, scope, shown] = args;
    mockApi(
      routes({ ...managerMe, permissions: { 'channel.view': ALL, 'booking.settings': scope } }),
    );
    renderScreen(<ChannelPage />);
    const links = await tabs();
    expect(links.map((link) => link.textContent)).toContain('Đặt lịch');
    expect(links.some((link) => link.getAttribute('href') === '/cai-dat/voucher')).toBe(shown);
  });

  it('offers personal appearance without loading other settings screens', async () => {
    const calls = mockApi(routes({ ...managerMe, permissions: { 'chat.view': ALL } }));
    renderScreen(<AppearancePage />);
    const links = await tabs();
    expect(links.map((link) => link.textContent)).toEqual([
      'Thông báo',
      'Giao diện',
      'Cài ứng dụng',
    ]);
    expect(links[1]?.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('radiogroup')).toBeTruthy();
    expect(
      calls.some(
        (c) =>
          c.path === '/tenant/subscription' ||
          c.path === '/branches' ||
          c.path.startsWith('/channel-accounts'),
      ),
    ).toBe(false);
  });

  it.each([SettingsPage, BranchesPage])(
    'keeps a forbidden route outside the frame',
    async (Page) => {
      const calls = mockApi(routes(managerMe));
      renderScreen(<Page />);
      expect(
        await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' }),
      ).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Cài đặt' })).toBeNull();
      expect(screen.queryByRole('navigation', { name: 'Mục cài đặt' })).toBeNull();
      expect(calls.some((c) => c.path === '/branches' || c.path === '/tenant')).toBe(false);
    },
  );

  it.each([2, 5])('shows plan name and actual usage for %i used branches', async (usedBranches) => {
    mockApi(routes(owner, { usedBranches }));
    renderScreen(<SettingsPage />);
    expect(await screen.findByText('Chuyên nghiệp')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Gói cước' })).toBeTruthy();
    expect(screen.getByText(`${usedBranches} / 3 cơ sở · 21 / 30 nhân viên`)).toBeTruthy();
  });

  it('does not fetch or show a plan without subscription.manage', async () => {
    const calls = mockApi(routes({ ...managerMe, permissions: { 'tenant.settings': ALL } }));
    renderScreen(<SettingsPage />);
    await screen.findByLabelText('Tên spa');
    expect(screen.queryByText('Gói cước')).toBeNull();
    expect(calls.some((c) => c.path === '/tenant/subscription')).toBe(false);
  });

  it('renders branch cards with their existing actions and no actions on archived branches', async () => {
    mockApi(routes(owner, { branches: [branch(1), branch(2, 'archived')] }));
    renderScreen(<BranchesPage />);
    const list = await screen.findByRole('list', { name: 'Cơ sở' });
    const items = await within(list).findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByRole('heading', { level: 3, name: 'Cơ sở 1' })).toBeTruthy();
    expect(within(items[0]!).getByRole('button', { name: 'Sửa Cơ sở 1' })).toBeTruthy();
    expect(within(items[0]!).getByRole('button', { name: 'Ngừng hoạt động Cơ sở 1' })).toBeTruthy();
    expect(within(items[0]!).getByText('09xx xxx 123')).toBeTruthy();
    expect(within(items[1]!).getByRole('heading', { level: 3, name: /Cơ sở 2/ })).toBeTruthy();
    expect(within(items[1]!).getByText('Đã ngừng')).toBeTruthy();
    expect(within(items[1]!).queryByRole('button')).toBeNull();
  });

  it('shows the branch empty state', async () => {
    mockApi(routes(owner, { branches: [] }));
    renderScreen(<BranchesPage />);
    expect(await screen.findByRole('heading', { name: 'Một khoảng lặng nhỏ' })).toBeTruthy();
    expect(screen.getByText('Chưa có cơ sở nào.')).toBeTruthy();
  });
});
