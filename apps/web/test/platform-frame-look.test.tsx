// @vitest-environment jsdom
// S3-00e1: the Super Admin area follows the demo `Admin` frame (logo, two-link menu, theme toggle,
// "Thoát", lock strip), the TOTP login uses the shared AuthFrame, and both Zalo health pages use the
// S3-00a/b components. A scripted fetch plays the platform API; nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthFrame } from '../components/auth/auth-frame';
import { ChannelHealthOverview } from '../components/platform/channel-health-overview';
import { ChannelHealthTenant } from '../components/platform/channel-health-tenant';
import { PlatformLogin } from '../components/platform/platform-login';
import { PlatformShell } from '../components/platform/platform-shell';
import { AuthProvider } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/quan-tri',
}));

const LOCK =
  'Super Admin không xem được khách hàng, tin nhắn hoặc nhân viên của tenant; không đăng nhập thay người dùng.';
const token = () => json({ accessToken: 'PLATFORM-TOKEN', tokenType: 'Bearer', expiresIn: 900 });
const wrap = (ui: React.ReactNode) =>
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider kind="platform">{ui}</AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );

beforeEach(() => {
  replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Super Admin frame', () => {
  it('has the logo home link, one lock strip, the two-link menu, the theme toggle and Thoát', async () => {
    mockApi((c) => (c.path === '/platform/auth/refresh' ? token() : undefined));
    wrap(<PlatformShell>content</PlatformShell>);
    const logo = await screen.findByRole('link', { name: /spamkt/ });
    expect(logo.getAttribute('href')).toBe('/quan-tri');
    const notes = screen.getAllByRole('note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toContain(LOCK);
    const nav = screen.getByRole('navigation', { name: 'Khu quản trị' });
    expect(within(nav).getAllByRole('link')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /^Giao diện:/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thoát' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Về đăng nhập spa/ })).toBeNull();
    expect(screen.queryByText(/Về đăng nhập spa/)).toBeNull();
  });

  it('shows no lock strip to an anonymous visitor', async () => {
    mockApi(() => problem(401, 'PLATFORM_AUTH_REFRESH_INVALID'));
    wrap(<PlatformShell>content</PlatformShell>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/quan-tri/dang-nhap'));
    expect(screen.queryByRole('note')).toBeNull();
  });
});

describe('Super Admin login', () => {
  it('uses the auth frame with the platform copy and keeps the three fields', () => {
    mockApi(() => undefined);
    wrap(<PlatformLogin />);
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]?.textContent).toBe('Quản trị nền tảng');
    expect(screen.getByText('Không gian Super Admin')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Giao diện:/ })).toBeTruthy();
    for (const label of ['Email', 'Mật khẩu', 'Mã xác thực (6 số)'])
      expect(screen.getByLabelText(label)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đăng nhập' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Quên mật khẩu/ })).toBeNull();
    expect(screen.queryByText(/Chào mừng trở lại/)).toBeNull();
  });

  it('leaves the tenant copy of AuthFrame unchanged when no copy is given', () => {
    render(
      <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
        <AuthFrame title="Đăng nhập">
          <p>x</p>
        </AuthFrame>
      </IntlProvider>,
    );
    expect(screen.getByText('Chăm sóc bằng sự thấu hiểu.')).toBeTruthy();
  });
});

const AS_OF = '2026-11-07T02:42:00.000Z';
const zero = {
  qr_required: 0,
  connecting: 0,
  connected: 0,
  disconnected: 0,
  taken_over: 0,
  blocked: 0,
};
const OVERVIEW = {
  total: 231,
  byState: {
    connected: 212,
    connecting: 3,
    qr_required: 9,
    disconnected: 4,
    taken_over: 2,
    blocked: 1,
  },
  drops24h: 37,
  unconfirmed: 5,
};
const tenant = (n: number, over: Record<string, unknown> = {}) => ({
  tenantId: uid(40 + n),
  name: `Spa ${n}`,
  slug: `spa${n}`,
  status: 'active',
  accounts: 3,
  byState: { ...zero, connected: 2, taken_over: 1 },
  unconfirmed: 0,
  drops24h: 4,
  lastEventNewest: '2026-11-07T02:41:00.000Z',
  lastEventOldest: '2026-11-07T01:55:00.000Z',
  ...over,
});
const list = (items: unknown[], overview = OVERVIEW) => ({
  asOf: AS_OF,
  overview,
  items,
  nextCursor: null,
});

const labelled = (table: HTMLElement) => {
  const cells = within(table).getAllByRole('cell');
  expect(cells.length).toBeGreaterThan(0);
  for (const cell of cells) expect(cell.getAttribute('data-label') ?? '').not.toBe('');
};

describe('Zalo health overview look', () => {
  it('has a page heading with eyebrow, a "Theo tenant" card and labelled cells', async () => {
    mockApi(() => json(list([tenant(1), tenant(2, { status: 'suspended' })])));
    renderScreen(<ChannelHealthOverview />);
    const table = await screen.findByRole('table', { name: 'Sức khỏe phiên Zalo theo tenant' });
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]?.textContent).toBe('Sức khỏe phiên Zalo');
    expect(screen.getByText('Quản trị nền tảng')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Theo tenant' })).toBeTruthy();
    labelled(table);
  });

  it('shows an empty state on an empty platform and a danger notice with retry on error', async () => {
    mockApi(() => json(list([], { ...OVERVIEW, total: 0, byState: zero })));
    renderScreen(<ChannelHealthOverview />);
    expect(await screen.findByRole('heading', { name: 'Một khoảng lặng nhỏ' })).toBeTruthy();
    expect(screen.getByText('Chưa có tài khoản Zalo nào trên nền tảng.')).toBeTruthy();
    cleanup();

    mockApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    renderScreen(<ChannelHealthOverview />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được.');
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});

const ID = uid(60);
const account = (n: number, over: Record<string, unknown> = {}) => ({
  channelAccountId: uid(70 + n),
  kind: 'zalo_personal',
  sessionState: 'connected',
  statusReason: null,
  closeCode: null,
  statusChangedAt: '2026-11-07T00:12:00.000Z',
  lastEventAt: '2026-11-07T02:41:00.000Z',
  lastProbeAt: '2026-11-07T02:41:00.000Z',
  unconfirmed: false,
  drops24h: 1,
  ...over,
});

describe('Zalo health of one tenant look', () => {
  it('keeps the status out of the h1, labels every cell and shows the notice', async () => {
    mockApi(() =>
      json({
        asOf: AS_OF,
        tenant: { id: ID, name: 'Spa Hoa Mai', slug: 'hoamai', status: 'active' },
        items: [account(1), account(2, { unconfirmed: true })],
        nextCursor: null,
      }),
    );
    renderScreen(<ChannelHealthTenant id={ID} />);
    const table = await screen.findByRole('table', { name: 'Tài khoản Zalo của tenant' });
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toBe('Spa Hoa Mai (hoamai)');
    const status = screen.getByText('Hoạt động');
    expect(h1.contains(status)).toBe(false);
    labelled(table);
    const note = screen.getByRole('note');
    expect(note.textContent).toContain('Super Admin không kết nối, quét lại hay gỡ tài khoản.');
    expect(screen.getByRole('link', { name: 'Mở trang tenant' }).getAttribute('href')).toBe(
      `/quan-tri/tenant/${ID}`,
    );
  });
});
