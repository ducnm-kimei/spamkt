// @vitest-environment jsdom
// S1-21a: Super Admin login and shell. A scripted fetch plays the API; nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformLogin } from '../components/platform/platform-login';
import { PlatformShell } from '../components/platform/platform-shell';
import { AuthProvider } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { json, mockApi, problem } from './helpers/api-harness';

const replace = vi.fn();
let pathname = '/quan-tri';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
}));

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
  pathname = '/quan-tri';
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function fill(email = 'admin@spamkt.vn', password = 'Mat-khau-dung-1', code = '123456') {
  await userEvent.type(screen.getByLabelText('Email'), email);
  await userEvent.type(screen.getByLabelText('Mật khẩu'), password);
  await userEvent.type(screen.getByLabelText('Mã xác thực (6 số)'), code);
  await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
}

describe('PlatformLogin', () => {
  it('sends email, password and code together to the platform endpoint and enters /quan-tri', async () => {
    const calls = mockApi((c) => (c.path === '/platform/auth/login' ? token() : undefined));
    wrap(<PlatformLogin />);
    await fill();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/quan-tri'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: '/platform/auth/login',
      body: { email: 'admin@spamkt.vn', password: 'Mat-khau-dung-1', totpCode: '123456' },
    });
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(screen.queryByText(/quên mật khẩu/i)).toBeNull();
  });

  it('keeps only digits in the code and asks for all three fields before calling', async () => {
    const calls = mockApi(() => undefined);
    wrap(<PlatformLogin />);
    await userEvent.type(screen.getByLabelText('Mã xác thực (6 số)'), '12ab34');
    expect((screen.getByLabelText('Mã xác thực (6 số)') as HTMLInputElement).value).toBe('1234');
    await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Nhập email, mật khẩu và mã 6 số',
    );
    expect(calls).toHaveLength(0);
  });

  it('tries even when the browser says it is offline, and words the failure for it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    wrap(<PlatformLogin />);
    await fill();
    expect((await screen.findByRole('alert')).textContent).toContain('Không có kết nối');
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('links the error to the fields and moves focus to the first one at fault', async () => {
    mockApi(() => undefined);
    wrap(<PlatformLogin />);
    await userEvent.type(screen.getByLabelText('Email'), 'admin@spamkt.vn');
    await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    const alert = await screen.findByRole('alert');
    const password = screen.getByLabelText('Mật khẩu');
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(password.getAttribute('aria-describedby')).toBe(alert.id);
    expect(document.activeElement).toBe(password);
    expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBeNull();
  });

  it('after a refused login, marks the fields and returns focus to the password', async () => {
    mockApi(() => problem(401, 'PLATFORM_AUTH_INVALID_CREDENTIALS'));
    wrap(<PlatformLogin />);
    await fill();
    const alert = await screen.findByRole('alert');
    for (const label of ['Email', 'Mật khẩu', 'Mã xác thực (6 số)']) {
      expect(screen.getByLabelText(label).getAttribute('aria-describedby')).toContain(alert.id);
    }
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Mật khẩu')));
  });

  it('reads every failure alike and empties the password and the code', async () => {
    mockApi(() => problem(401, 'PLATFORM_AUTH_INVALID_CREDENTIALS'));
    wrap(<PlatformLogin />);
    await fill();
    expect((await screen.findByRole('alert')).textContent).toContain('Sai thông tin đăng nhập.');
    expect((screen.getByLabelText('Mật khẩu') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Mã xác thực (6 số)') as HTMLInputElement).value).toBe('');
    expect(replace).not.toHaveBeenCalled();
  });

  it('tells how long to wait on 429 and survives an outage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'about:blank',
              title: 'x',
              status: 429,
              code: 'PLATFORM_AUTH_TOO_MANY_ATTEMPTS',
              instance: '/',
              requestId: 'r',
            }),
            {
              status: 429,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
            },
          ),
      ),
    );
    wrap(<PlatformLogin />);
    await fill();
    expect((await screen.findByRole('alert')).textContent).toContain('Thử lại sau 2 phút.');
    cleanup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    wrap(<PlatformLogin />);
    await fill();
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa đăng nhập được');
  });
});

describe('PlatformShell', () => {
  it('uses the platform refresh endpoint, never the tenant one, and logs out through the platform endpoint', async () => {
    const calls = mockApi((c) => (c.path === '/platform/auth/refresh' ? token() : undefined));
    wrap(<PlatformShell />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thoát' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/quan-tri/dang-nhap'));
    expect(calls.map((c) => c.path)).toEqual(['/platform/auth/refresh', '/platform/auth/logout']);
  });

  // S2-18d: the menu marks the current area: "Tenant" on the list and a tenant's page, "Kênh Zalo"
  // on the channel health pages.
  it.each([
    ['/quan-tri/kenh-zalo', 'Kênh Zalo', 'Tenant'],
    ['/quan-tri/kenh-zalo/0190b2c0-0000-7000-8000-000000000060', 'Kênh Zalo', 'Tenant'],
    ['/quan-tri/tenant/0190b2c0-0000-7000-8000-000000000060', 'Tenant', 'Kênh Zalo'],
    ['/quan-tri', 'Tenant', 'Kênh Zalo'],
  ])('on %s marks "%s" as the current page, not "%s"', async (path, current, other) => {
    pathname = path;
    mockApi((c) => (c.path === '/platform/auth/refresh' ? token() : undefined));
    wrap(<PlatformShell />);
    const nav = await screen.findByRole('navigation', { name: 'Khu quản trị' });
    const on = within(nav).getByRole('link', { name: current });
    const off = within(nav).getByRole('link', { name: other });
    expect(on.getAttribute('aria-current')).toBe('page');
    expect(off.getAttribute('aria-current')).toBeNull();
    expect(within(nav).getByRole('link', { name: 'Tenant' }).getAttribute('href')).toBe(
      '/quan-tri',
    );
    expect(within(nav).getByRole('link', { name: 'Kênh Zalo' }).getAttribute('href')).toBe(
      '/quan-tri/kenh-zalo',
    );
  });

  it('sends an anonymous visitor to the login page and shows a retry when offline', async () => {
    mockApi(() => problem(401, 'PLATFORM_AUTH_REFRESH_INVALID'));
    wrap(<PlatformShell />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/quan-tri/dang-nhap'));
    cleanup();
    replace.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    wrap(<PlatformShell />);
    expect(await screen.findByText('Không kết nối được máy chủ.')).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });
});
