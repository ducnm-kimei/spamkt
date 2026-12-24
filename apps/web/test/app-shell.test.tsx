// @vitest-environment jsdom
// S1-17j: the signed-in frame. The API is a scripted fetch; nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  brandPalette,
  LEGACY_BRAND_COLOR_HEX,
  SYSTEM_ROLE_TEMPLATES,
  type SystemRoleKey,
} from '@spamkt/shared';
import { AppShell } from '../components/app/app-shell';
import { ToastProvider } from '../components/ui/toast';
import { json } from './helpers/api-harness';
import { AuthProvider } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const replace = vi.fn();
let pathname = '/';
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}));

// The frame opens the realtime socket (S2-16a): a stand-in, so no test opens a connection.
vi.mock('@/lib/realtime/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/realtime/socket')>()),
  openRealtimeSocket: () => ({ connect: vi.fn(), disconnect: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

const A = '0190b2c0-0000-7000-8000-00000000000a';
const B = '0190b2c0-0000-7000-8000-00000000000b';
const USER = '0190b2c0-0000-7000-8000-0000000000aa';

const me = (
  branches: { id: string; name: string }[],
  permissions: Record<string, unknown> = {},
) => ({
  user: { id: USER, fullName: 'Nguyễn Thị Lan', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches,
  permissions,
});
const ALL = { all: true, branchIds: [], assigned: false, own: false };

// jsdom does not implement the native dialog methods (see ui-dialog-toast.test.tsx).
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

function mockApi(options: {
  refresh: number;
  me?: unknown;
  meHandler?: () => Response | Promise<Response>;
  extra?: (path: string) => Response | undefined;
}) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (path === '/api/auth/refresh') {
        return options.refresh === 200
          ? json({ accessToken: 'T', tokenType: 'Bearer', expiresIn: 900 })
          : json(
              {
                type: 'about:blank',
                title: 'x',
                status: options.refresh,
                code: 'AUTH_REFRESH_INVALID',
                instance: '/',
                requestId: 'r',
              },
              options.refresh,
            );
      }
      if (path === '/api/me') return options.meHandler ? options.meHandler() : json(options.me);
      const extra = options.extra?.(path);
      if (extra) return extra;
      return new Response(null, { status: 204 });
    }),
  );
  return calls;
}

function renderShell(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <AuthProvider>
            <AppShell>
              <p>Nội dung trang</p>
            </AppShell>
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

beforeEach(() => {
  replace.mockClear();
  pathname = '/';
  search = '';
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AppShell', () => {
  it('offers quick navigation and logs out from the workspace sheet without next', async () => {
    pathname = '/hop-chat';
    search = 'trang=2';
    const calls = mockApi({ refresh: 200, me: me([], { 'chat.view': ALL }) });
    renderShell();
    const quick = await screen.findByRole('navigation', { name: 'Điều hướng nhanh' });
    await userEvent.click(within(quick).getByRole('button', { name: 'Thêm' }));
    const dialog = screen.getByRole('dialog', { name: 'Không gian làm việc' });
    expect(screen.getAllByRole('navigation', { name: 'Menu chính' })).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
    expect(calls).toContain('POST /api/auth/logout');
    expect(replace).not.toHaveBeenCalledWith(expect.stringContaining('next='));
  });

  it('shares the remembered branch choice with the workspace sheet', async () => {
    mockApi({
      refresh: 200,
      me: me([
        { id: A, name: 'Cơ sở Q1' },
        { id: B, name: 'Cơ sở Q7' },
      ]),
    });
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm' }));
    const dialog = screen.getByRole('dialog', { name: 'Không gian làm việc' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' }));
    await userEvent.click(within(dialog).getByRole('option', { name: 'Cơ sở Q7' }));
    expect(localStorage.getItem(`spamkt.branch.${USER}`)).toBe(B);
    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).getByRole('button', { name: 'Cơ sở: Cơ sở Q7' })).toBeTruthy();
  });

  it('shows loading shapes without a permission menu while /me is pending', async () => {
    const calls = mockApi({
      refresh: 200,
      meHandler: () => new Promise<Response>(() => {}),
    });
    renderShell();
    await waitFor(() => expect(calls).toContain('GET /api/me'));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('Đang tải…');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(status.querySelector('[aria-hidden="true"]')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Menu chính' })).toBeNull();
  });

  it('offers the theme toggle and the notification bell without global search', async () => {
    mockApi({
      refresh: 200,
      me: me([{ id: A, name: 'Cơ sở Q1' }]),
      extra: (path) =>
        path === '/api/notifications'
          ? json({ items: [], nextCursor: null, unreadCount: 0 })
          : undefined,
    });
    renderShell();
    await screen.findByText('Nội dung trang');
    expect(screen.getByRole('button', { name: /^Giao diện:/ })).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('button', { name: /^Thông báo/ })).toBeTruthy();
  });

  it('sends an anonymous visitor to the login page, remembering where they were', async () => {
    pathname = '/khach-hang';
    search = 'trang=2';
    mockApi({ refresh: 401 });
    renderShell();
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith('/dang-nhap?next=%2Fkhach-hang%3Ftrang%3D2'),
    );
    expect(screen.queryByText('Nội dung trang')).toBeNull();
  });

  it('shows a retry, not the login page, when the server cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    renderShell();
    expect(await screen.findByText('Không kết nối được máy chủ')).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it('draws the frame for a signed-in user, with the menu and a skip link', async () => {
    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    expect(screen.getByText('Nguyễn Thị Lan')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Menu chính' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Trang chủ' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Bỏ qua tới nội dung chính' })).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Bỏ qua tới nội dung chính' }).getAttribute('href'),
    ).toBe('#main');
    expect(document.getElementById('main')?.getAttribute('tabindex')).toBe('-1');
    // One branch: nothing to choose.
    expect(screen.queryByRole('button', { name: /^Cơ sở:/ })).toBeNull();
    expect(within(screen.getByRole('complementary')).getByText('Cơ sở Q1')).toBeTruthy();
  });

  it('offers the branches, remembers the choice on the device and restores it', async () => {
    const branches = [
      { id: A, name: 'Cơ sở Q1' },
      { id: B, name: 'Cơ sở Q7' },
    ];
    mockApi({ refresh: 200, me: me(branches) });
    const first = renderShell();
    await userEvent.click(await screen.findByRole('button', { name: 'Cơ sở: Tất cả cơ sở' }));
    await userEvent.click(screen.getByRole('option', { name: 'Cơ sở Q7' }));
    expect(localStorage.getItem(`spamkt.branch.${USER}`)).toBe(B);
    first.unmount();

    mockApi({ refresh: 200, me: me(branches) });
    renderShell();
    expect(await screen.findByRole('button', { name: 'Cơ sở: Cơ sở Q7' })).toBeTruthy();
  });

  it('logs out through the API and leaves for the login page', async () => {
    const calls = mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: 'Mở menu tài khoản' }));
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
    expect(calls).toContain('POST /api/auth/logout');
  });

  it('keeps the frame when a background refetch of /me fails', async () => {
    let fail = false;
    mockApi({
      refresh: 200,
      meHandler: () =>
        fail ? json({ status: 500 }, 500) : json(me([{ id: A, name: 'Cơ sở Q1' }])),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderShell(client);
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    fail = true;
    await client.refetchQueries({ queryKey: ['me'] });
    expect(screen.getByText('Nội dung trang')).toBeTruthy();
    expect(screen.queryByText('Không tải được thông tin tài khoản')).toBeNull();
  });

  it('gives a way out when /me is refused for a reason that is not a dead session', async () => {
    pathname = '/khach-hang';
    search = 'trang=2';
    mockApi({ refresh: 200, meHandler: () => json({ status: 403 }, 403) });
    renderShell();
    expect(await screen.findByText('Không tải được thông tin tài khoản')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
  });

  it('a deliberate logout does not carry a next target; an ended session does', async () => {
    pathname = '/khach-hang';
    search = 'trang=2';
    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: 'Mở menu tài khoản' }));
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
    expect(replace).not.toHaveBeenCalledWith(expect.stringContaining('next='));
  });

  it('falls back to a branch the user still has when the chosen one is removed', async () => {
    const C = '0190b2c0-0000-7000-8000-00000000000c';
    localStorage.setItem(`spamkt.branch.${USER}`, B);
    let branches = [
      { id: A, name: 'Cơ sở Q1' },
      { id: B, name: 'Cơ sở Q7' },
    ];
    mockApi({ refresh: 200, meHandler: () => json(me(branches)) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderShell(client);
    expect(await screen.findByRole('button', { name: 'Cơ sở: Cơ sở Q7' })).toBeTruthy();
    branches = [
      { id: A, name: 'Cơ sở Q1' },
      { id: C, name: 'Cơ sở Q9' },
    ];
    await client.refetchQueries({ queryKey: ['me'] });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Cơ sở: Cơ sở Q1' })).toBeTruthy(),
    );
  });

  it('shows Cài đặt at the channel tab with channel.view only', async () => {
    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }], { 'channel.view': ALL }) });
    const first = renderShell();
    const link = await screen.findByRole('link', { name: 'Cài đặt' });
    expect(screen.queryByRole('link', { name: 'Kênh Zalo' })).toBeNull();
    expect(link.getAttribute('href')).toBe('/cai-dat/kenh-zalo');
    first.unmount();

    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Cài đặt' }).getAttribute('href')).toBe(
      '/cai-dat/thong-bao',
    );
    expect(screen.queryByRole('link', { name: 'Kênh Zalo' })).toBeNull();
  });

  it('shows "Inbox" in the menu only with chat.view', async () => {
    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }], { 'chat.view': ALL }) });
    const first = renderShell();
    const link = await screen.findByRole('link', { name: 'Inbox' });
    expect(link.getAttribute('href')).toBe('/hop-chat');
    expect(link.getAttribute('aria-current')).toBeNull();
    first.unmount();

    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Inbox' })).toBeNull();
  });

  it('keeps "Inbox" current on an open conversation, and only that item', async () => {
    pathname = `/hop-chat/${B}`;
    mockApi({
      refresh: 200,
      me: me([{ id: A, name: 'Cơ sở Q1' }], { 'chat.view': ALL, 'channel.view': ALL }),
    });
    renderShell();
    const link = await screen.findByRole('link', { name: 'Inbox' });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(
      within(screen.getByRole('navigation', { name: 'Menu chính' }))
        .getAllByRole('link')
        .filter((item) => item.getAttribute('aria-current') === 'page'),
    ).toEqual([link]);
    expect(screen.getByRole('link', { name: 'Cài đặt' }).getAttribute('aria-current')).toBeNull();
  });

  it("shows the owner's Zalo alert bar in the frame", async () => {
    const calls = mockApi({
      refresh: 200,
      me: me([{ id: A, name: 'Cơ sở Q1' }], { 'channel.view': ALL, 'channel.connect': ALL }),
      extra: (path) =>
        path === '/api/channel-accounts/health'
          ? json({
              items: [
                {
                  id: B,
                  branchId: A,
                  branchName: 'Cơ sở Q1',
                  displayName: 'Spa Hoa Mai Q1',
                  sessionState: 'blocked',
                  statusReason: null,
                  statusChangedAt: '2026-11-06T00:00:00.000Z',
                  lastEventAt: null,
                  lastProbeAt: null,
                  lastConnectedAt: null,
                  drops24h: 0,
                  unconfirmed: false,
                },
              ],
              nextCursor: null,
              asOf: '2026-11-06T00:01:00.000Z',
            })
          : undefined,
    });
    renderShell();
    expect(await screen.findByText('Zalo cơ sở Cơ sở Q1: Đã dừng, cần quét lại')).toBeTruthy();
    expect(screen.getByText('Nội dung trang')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở Kênh Zalo' }).getAttribute('href')).toBe(
      '/cai-dat/kenh-zalo',
    );
    expect(calls).toContain('GET /api/channel-accounts/health');
  });

  it('shows no alert bar and asks nothing about channels without channel.connect', async () => {
    const calls = mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    expect(calls.some((c) => c.includes('/channel-accounts'))).toBe(false);
  });
});

describe('demo sidebar', () => {
  it('loads the tenant name into the branch card and footer using one cache', async () => {
    const calls = mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) =>
        path === '/api/tenant'
          ? json({ name: 'Spa Hoa Mai', settings: { loginOtp: 'off', brandColor: null } })
          : undefined,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderShell(client);
    const sidebar = await screen.findByRole('complementary');
    expect(await within(sidebar).findByText('Spa Hoa Mai')).toBeTruthy();
    expect(within(screen.getByRole('contentinfo')).getByText('Spa Hoa Mai')).toBeTruthy();
    expect(calls.filter((c) => c === 'GET /api/tenant')).toHaveLength(1);
    act(() => {
      client.setQueryData(['tenant'], {
        name: 'Spa Mới',
        settings: { loginOtp: 'off', brandColor: null },
      });
    });
    expect(await within(sidebar).findByText('Spa Mới')).toBeTruthy();
  });

  it('shows the tenant logo and name in the sidebar brand block, or initials without a logo', async () => {
    mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) =>
        path === '/api/tenant'
          ? json({ name: 'Spa Hoa Mai', logoUrl: 'https://x.test/l.png', settings: {} })
          : undefined,
    });
    const first = renderShell();
    const sidebar = await screen.findByRole('complementary');
    expect(await within(sidebar).findByText('Spa Hoa Mai')).toBeTruthy();
    const img = sidebar.querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://x.test/l.png');
    expect(img?.getAttribute('alt')).toBe('');
    first.unmount();

    mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) =>
        path === '/api/tenant' ? json({ name: 'Spa Hoa Mai', settings: {} }) : undefined,
    });
    renderShell();
    const second = await screen.findByRole('complementary');
    expect(await within(second).findByText('Spa Hoa Mai')).toBeTruthy();
    expect(within(second).getByText('HM')).toBeTruthy();
    expect(second.querySelector('img')).toBeNull();
  });

  const LOGO = 'https://x.test/l.png';
  const tenantApi = (body: unknown) =>
    mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) => (path === '/api/tenant' ? json(body) : undefined),
    });

  it('links the spa brand to the home page with a single name in the sidebar', async () => {
    tenantApi({ name: 'Spa Hoa Mai', logoUrl: LOGO, settings: {} });
    renderShell();
    const sidebar = await screen.findByRole('complementary');
    const link = await within(sidebar).findByRole('link', { name: 'Spa Hoa Mai, về trang đầu' });
    expect(link.getAttribute('href')).toBe('/');
    expect(within(sidebar).getAllByText('Spa Hoa Mai')).toHaveLength(1);
  });

  it('shows no spamkt branding in the sidebar or the topbar', async () => {
    tenantApi({ name: 'Spa Hoa Mai', logoUrl: LOGO, settings: {} });
    renderShell();
    const sidebar = await screen.findByRole('complementary');
    await within(sidebar).findByText('Spa Hoa Mai');
    const banner = screen.getByRole('banner');
    for (const root of [sidebar, banner]) {
      expect(root.textContent?.toLowerCase()).not.toContain('spamkt');
      expect(root.textContent).not.toContain('SPA MARKETING');
      for (const el of root.querySelectorAll('[aria-label]')) {
        expect(el.getAttribute('aria-label')?.toLowerCase()).not.toContain('spamkt');
      }
    }
  });

  it('falls back to a nameless home link while the tenant is not loaded', async () => {
    mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) => (path === '/api/tenant' ? json({}, 500) : undefined),
    });
    renderShell();
    const sidebar = await screen.findByRole('complementary');
    expect(await within(sidebar).findByRole('link', { name: 'Về trang đầu' })).toBeTruthy();
  });

  it('shows the tenant logo as the home link in the topbar', async () => {
    tenantApi({ name: 'Spa Hoa Mai', logoUrl: LOGO, settings: {} });
    renderShell();
    const banner = await screen.findByRole('banner');
    const link = await within(banner).findByRole('link', { name: 'Spa Hoa Mai, về trang đầu' });
    expect(link.getAttribute('href')).toBe('/');
    expect(banner.querySelector('img')?.getAttribute('src')).toBe(LOGO);
  });

  it('shows the tenant initials in the topbar without a logo', async () => {
    tenantApi({ name: 'Spa Hoa Mai', settings: {} });
    renderShell();
    const banner = await screen.findByRole('banner');
    expect(await within(banner).findByText('HM')).toBeTruthy();
  });

  it('marks <html> with the tenant brand colour and clears it when the shell leaves', async () => {
    mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) =>
        path === '/api/tenant'
          ? json({
              name: 'Spa Hoa Mai',
              settings: { loginOtp: 'off', brandColor: LEGACY_BRAND_COLOR_HEX.teal },
            })
          : undefined,
    });
    const { unmount } = renderShell();
    await waitFor(() => expect(document.documentElement.dataset.tenantBrand).toBe(''));
    expect(document.documentElement.style.getPropertyValue('--tenant-brand')).toBe(
      brandPalette(LEGACY_BRAND_COLOR_HEX.teal).light.brand,
    );
    unmount();
    expect(document.documentElement.dataset.tenantBrand).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue('--tenant-brand')).toBe('');
  });

  it('keeps the shell and page available when the tenant request fails', async () => {
    const calls = mockApi({
      refresh: 200,
      me: me([]),
      extra: (path) => (path === '/api/tenant' ? json({ status: 500 }, 500) : undefined),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderShell(client);
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    await waitFor(() => expect(client.getQueryState(['tenant'])?.status).toBe('error'));
    expect(calls).toContain('GET /api/tenant');
    expect(screen.getByRole('complementary')).toBeTruthy();
    expect(
      within(screen.getByRole('complementary'))
        .getByRole('link', { name: 'Về trang đầu' })
        .getAttribute('href'),
    ).toBe('/');
    expect(screen.getByRole('contentinfo').textContent).toBe('Được chăm chút bởi spamkt');
  });

  it.each([
    [
      'owner',
      [
        'Tổng quan',
        'Inbox',
        'Khách hàng',
        'Bán lẻ',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Nghỉ & đổi ca',
        'Campaign chăm sóc',
        'Báo cáo',
        'Nhân viên & quyền',
        'Nhật ký hoạt động',
        'Cài đặt',
      ],
    ],
    [
      'manager',
      [
        'Tổng quan',
        'Inbox',
        'Khách hàng',
        'Bán lẻ',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Nghỉ & đổi ca',
        'Campaign chăm sóc',
        'Báo cáo',
        'Nhân viên & quyền',
        'Cài đặt',
      ],
    ],
    [
      'sale',
      [
        'Tổng quan',
        'Inbox',
        'Khách hàng',
        'Bán lẻ',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Báo cáo',
        'Cài đặt',
      ],
    ],
    [
      'technician',
      [
        'Tổng quan',
        'Inbox',
        'Khách hàng',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Nghỉ & đổi ca',
        'Báo cáo',
        'Cài đặt',
      ],
    ],
    ['custom', ['Tổng quan', 'Inbox', 'Cài đặt']],
  ] as const)('renders the ordered groups for %s', async (role, labels) => {
    const grants =
      role === 'custom'
        ? { 'chat.view': 'all' }
        : SYSTEM_ROLE_TEMPLATES[role as SystemRoleKey].grants;
    const permissions = Object.fromEntries(
      Object.entries(grants).map(([permission, scope]) => [
        permission,
        {
          all: scope === 'all',
          branchIds: scope === 'branch' ? [A] : [],
          assigned: scope === 'assigned',
          own: scope === 'own',
        },
      ]),
    );
    mockApi({ refresh: 200, me: me([{ id: A, name: 'A' }], permissions) });
    renderShell();
    const nav = await screen.findByRole('navigation', { name: 'Menu chính' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(labels);
    expect(within(nav).queryByRole('link', { name: 'Tài khoản của tôi' })).toBeNull();
    if (role === 'owner') {
      const lists = within(nav).getAllByRole('list');
      expect(lists).toHaveLength(2);
      expect(lists[1]?.className).toContain('border-t');
    }
  });

  it('marks only the settings item current on the channel tab', async () => {
    pathname = '/cai-dat/kenh-zalo';
    mockApi({ refresh: 200, me: me([], { 'channel.view': ALL, 'tenant.settings': ALL }) });
    renderShell();
    const nav = await screen.findByRole('navigation', { name: 'Menu chính' });
    expect(
      within(nav)
        .getAllByRole('link')
        .filter((link) => link.getAttribute('aria-current') === 'page'),
    ).toEqual([within(nav).getByRole('link', { name: 'Cài đặt' })]);
  });
});
